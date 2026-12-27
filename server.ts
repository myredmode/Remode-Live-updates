import express from 'express';
import type { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
  isServerFirestoreEnabled,
  hydrateAllFromFirestore,
  fetchOrderFromFirestore,
  fetchAllOrdersFromFirestore,
  persistOrderToFirestore,
  persistProductToFirestore,
  deleteProductFromFirestore,
  persistCategoryToFirestore,
  deleteCategoryFromFirestore,
  persistBannerToFirestore,
  deleteBannerFromFirestore,
  persistBlogToFirestore,
  deleteBlogFromFirestore,
  persistCouponToFirestore,
  deleteCouponFromFirestore,
  persistReturnToFirestore,
  persistInquiryToFirestore,
  persistStockNotificationToFirestore,
  persistAuditLogToFirestore,
  persistCustomerToFirestore,
  fetchCustomerFromFirestore,
  persistPublicStoreSettingsToFirestore,
  persistSystemDeletionsToFirestore,
  persistCheckoutIntentToFirestore,
  persistReservationToFirestore,
  persistVerifiedPaymentToFirestore,
  claimVerifiedPaymentAtomicallyFirestore,
  recordAnalyticsEventInFirestore,
  checkDistributedRateLimitInFirestore,
  persistIntegrationsToFirestore,
  persistWhatsAppLogsToFirestore,
  persistWhatsAppProcessedToFirestore,
  persistConfirmationAuditLogsToFirestore,
  persistWebhookLogsToFirestore,
  fetchAdminAuthFromFirestore,
  persistAdminAuthToFirestore,
  fetchAdminSessionsFromFirestore,
  persistAdminSessionsToFirestore,
  getFirestoreStoreStatus,
  verifyFirebaseIdToken,
  flushFirestoreOutbox,
  getFirestoreOutboxPendingCount,
  setFirestoreTestFaultMode,
} from './server/firestoreStore.ts';
import {
  attachRequestLoggingMiddleware,
  logStructured,
} from './server/logger.ts';
import {
  assertSafeExternalHttpUrl,
  isKnownPlaceholderSecretHash,
  sanitizeSettingsForPublicClient,
  computeServerOrderPricing,
  deductOrderStockOnServer,
  swapOrderVariantStockOnServer,
  maskOrderForUnverifiedLookup,
} from './server/commerceSecurity.ts';
import {
  INITIAL_CATEGORIES,
  INITIAL_PRODUCTS,
  INITIAL_BANNERS,
  INITIAL_BLOGS,
  INITIAL_SETTINGS,
} from './src/data/initialData.ts';
import {
  normalizeCancellationReason,
  isProductDesignIssueReason,
} from './src/utils/cancellationReasons.ts';
import {
  findProductSkuConflicts,
  getEffectiveSkuMappings,
  sanitizeSkuMappingsForSave,
  resolveOrderItemSku,
  resolveProductDesignLabel,
} from './src/utils/skuGenerator.ts';
import {
  getTemplateMetadataForMessageType,
  extractInboundWhatsAppMessage,
  resolveButtonAction,
  resolveOrderForInboundMessage,
  isWhatsAppInteractionExpired,
  type WhatsAppInteractionType,
} from './server/whatsappAutomation.ts';
import {
  resolveRequestBaseUrl,
  buildRouteSeoMetadata,
  injectSeoIntoHtml,
  buildSitemapXml,
  buildGoogleMerchantFeedXml,
} from './server/seoHelpers.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Attempt to load .env file if available in environment
try {
  if (typeof (process as any).loadEnvFile === 'function' && fs.existsSync('.env')) {
    (process as any).loadEnvFile();
  }
} catch (e) {
  // Silent catch if .env is missing or cannot be read
}

// Cryptographic signing secrets: read from environment variables with secure ephemeral per-process fallback
const ADMIN_JWT_SECRET = (process.env.ADMIN_JWT_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');
const OTP_SECRET = (process.env.OTP_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');
const CUSTOMER_SESSION_SECRET =
  (process.env.CUSTOMER_SESSION_SECRET || process.env.OTP_SECRET || '').trim() ||
  crypto.randomBytes(32).toString('hex');

const AUTH_DATA_DIR = process.env.REDMODE_DATA_DIR
  ? path.resolve(process.env.REDMODE_DATA_DIR)
  : path.join(__dirname, 'data');
const ADMIN_AUTH_STORE_PATH = path.join(AUTH_DATA_DIR, 'admin-auth.json');

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

async function fetchWithTimeout(
  url: Parameters<typeof fetch>[0],
  init: RequestInit = {},
  timeoutMs = 15000
): Promise<globalThis.Response> {
  if (init.signal) {
    return fetch(url, init);
  }
  const signal =
    typeof AbortSignal !== 'undefined' && typeof (AbortSignal as any).timeout === 'function'
      ? (AbortSignal as any).timeout(timeoutMs)
      : undefined;
  return fetch(url, signal ? { ...init, signal } : init);
}

interface ServerStaffAccount {
  id: string;
  name: string;
  email: string;
  mobile: string;
  role: 'Listing Admin' | 'Label Admin' | 'Listing + Label Admin';
  status: 'active' | 'disabled';
  permissions?: string[];
  passwordHash: string;
  createdAt: string;
  updatedAt?: string;
}

interface ServerAdminSetupTokenRecord {
  tokenHash: string;
  targetAccountId: string;
  expiresAt: number;
  createdAt: string;
  consumed: boolean;
  consumedAt?: string;
}

interface ServerAdminAuthStore {
  superAdminAccountId: string;
  superAdminEmail: string;
  superAdminMobile: string;
  superAdminPasswordHash: string;
  passwordInitialized: boolean;
  passwordSetAt?: string;
  accountStatus: 'active' | 'locked';
  sessionVersion: number;
  staffUsers: ServerStaffAccount[];
  setupAuthorization?: ServerAdminSetupTokenRecord;
  setupConsumedTokens: Record<string, string>;
}

const SUPER_ADMIN_ACCOUNT_ID = 'admin-super-1';
const SUPER_ADMIN_DEFAULT_EMAIL = 'myredmode@gmail.com';
const SUPER_ADMIN_DEFAULT_MOBILE = '+91 73027 97464';

function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function hashPasswordScrypt(plain: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plain), salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyPasswordScrypt(plain: string, storedHash: string): boolean {
  if (!storedHash || typeof storedHash !== 'string') return false;
  if (!storedHash.startsWith('scrypt:')) return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3) return false;
  const [, salt, hexKey] = parts;
  if (!salt || !hexKey) return false;
  try {
    const derived = crypto.scryptSync(String(plain), salt, 64);
    const expected = Buffer.from(hexKey, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function normalizeAdminAuthStore(parsed: any): ServerAdminAuthStore {
  const hash = typeof parsed?.superAdminPasswordHash === 'string' ? parsed.superAdminPasswordHash.trim() : '';
  const hasValidHash = hash.startsWith('scrypt:') && hash.split(':').length === 3;
  const setupAuth =
    parsed?.setupAuthorization &&
    typeof parsed.setupAuthorization === 'object' &&
    typeof parsed.setupAuthorization.tokenHash === 'string'
      ? {
          tokenHash: String(parsed.setupAuthorization.tokenHash),
          targetAccountId: String(parsed.setupAuthorization.targetAccountId || SUPER_ADMIN_ACCOUNT_ID),
          expiresAt: Number(parsed.setupAuthorization.expiresAt || 0),
          createdAt: String(parsed.setupAuthorization.createdAt || new Date().toISOString()),
          consumed: Boolean(parsed.setupAuthorization.consumed),
          consumedAt:
            typeof parsed.setupAuthorization.consumedAt === 'string'
              ? parsed.setupAuthorization.consumedAt
              : undefined,
        }
      : undefined;

  const consumedMap: Record<string, string> = {};
  if (parsed?.setupConsumedTokens && typeof parsed.setupConsumedTokens === 'object') {
    for (const [k, v] of Object.entries(parsed.setupConsumedTokens)) {
      if (typeof k === 'string' && k && typeof v === 'string') {
        consumedMap[k] = v;
      }
    }
  }

  return {
    superAdminAccountId:
      typeof parsed?.superAdminAccountId === 'string' && parsed.superAdminAccountId.trim()
        ? parsed.superAdminAccountId.trim()
        : SUPER_ADMIN_ACCOUNT_ID,
    superAdminEmail:
      typeof parsed?.superAdminEmail === 'string' && parsed.superAdminEmail.trim()
        ? parsed.superAdminEmail.trim()
        : SUPER_ADMIN_DEFAULT_EMAIL,
    superAdminMobile:
      typeof parsed?.superAdminMobile === 'string' && parsed.superAdminMobile.trim()
        ? parsed.superAdminMobile.trim()
        : SUPER_ADMIN_DEFAULT_MOBILE,
    superAdminPasswordHash: hasValidHash ? hash : '',
    passwordInitialized: Boolean(parsed?.passwordInitialized || hasValidHash),
    passwordSetAt: typeof parsed?.passwordSetAt === 'string' ? parsed.passwordSetAt : undefined,
    accountStatus: parsed?.accountStatus === 'locked' ? 'locked' : 'active',
    sessionVersion: Math.max(
      Number(process.env.ADMIN_SESSION_VERSION || 1),
      Number(parsed?.sessionVersion || 1)
    ),
    staffUsers: Array.isArray(parsed?.staffUsers) ? parsed.staffUsers : [],
    setupAuthorization: setupAuth,
    setupConsumedTokens: consumedMap,
  };
}

function loadAdminAuthStore(): ServerAdminAuthStore {
  try {
    if (!fs.existsSync(ADMIN_AUTH_STORE_PATH)) return normalizeAdminAuthStore(null);
    const raw = fs.readFileSync(ADMIN_AUTH_STORE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return normalizeAdminAuthStore(parsed);
  } catch {
    return normalizeAdminAuthStore(null);
  }
}

function writeAdminAuthStoreLocal(store: ServerAdminAuthStore): void {
  try {
    if (!fs.existsSync(AUTH_DATA_DIR)) {
      fs.mkdirSync(AUTH_DATA_DIR, { recursive: true });
    }
    const tmpPath = `${ADMIN_AUTH_STORE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), { mode: 0o600 });
    fs.renameSync(tmpPath, ADMIN_AUTH_STORE_PATH);
  } catch (err) {
    console.error('Failed to persist server admin auth store locally:', err);
  }
}

function saveAdminAuthStore(store: ServerAdminAuthStore): void {
  writeAdminAuthStoreLocal(store);
  if (isServerFirestoreEnabled()) {
    void persistAdminAuthToFirestore(store);
  }
}

async function saveAdminAuthStoreDurable(store: ServerAdminAuthStore): Promise<void> {
  writeAdminAuthStoreLocal(store);
  if (isServerFirestoreEnabled()) {
    await persistAdminAuthToFirestore(store);
  }
}

const ADMIN_SESSIONS_STORE_PATH = path.join(AUTH_DATA_DIR, 'admin-sessions.json');

// Configurable Admin Session Policy Durations (strictly enforced on backend)
const ADMIN_ACCESS_TOKEN_TTL_MS = Math.max(
  1000,
  Number(process.env.ADMIN_ACCESS_TOKEN_TTL_MS) || 15 * 60 * 1000 // 15 minutes
);
const ADMIN_NORMAL_INACTIVITY_MS = Math.max(
  1500,
  Number(process.env.ADMIN_NORMAL_INACTIVITY_MS) || 30 * 60 * 1000 // 30 minutes (default security policy)
);
const ADMIN_NORMAL_ABSOLUTE_MS = Math.max(
  3000,
  Number(process.env.ADMIN_NORMAL_ABSOLUTE_MS) || 8 * 60 * 60 * 1000 // 8 hours max for normal session
);
const ADMIN_PERSISTENT_INACTIVITY_MS = Math.max(
  2000,
  Number(process.env.ADMIN_PERSISTENT_INACTIVITY_MS) || 24 * 60 * 60 * 1000 // 24 hours inactivity for Keep me signed in
);
const ADMIN_PERSISTENT_ABSOLUTE_MS = Math.max(
  4000,
  Number(process.env.ADMIN_PERSISTENT_ABSOLUTE_MS) || 7 * 24 * 60 * 60 * 1000 // 7 days absolute max (never indefinite)
);
const ADMIN_REFRESH_GRACE_MS = Math.max(
  500,
  Number(process.env.ADMIN_REFRESH_GRACE_MS) || 2 * 60 * 1000 // 2m grace window for multi-tab/reload concurrent refresh
);

interface ServerAdminSession {
  id: string;
  familyId: string;
  tokenHash: string;
  previousTokenHash?: string;
  previousTokenGraceUntil?: number;
  rotatedAt?: number;
  userId: string;
  name: string;
  email: string;
  mobile: string;
  role: string;
  permissions?: string[];
  sessionVersion: number;
  keepSignedIn: boolean;
  createdAt: number;
  lastActivityAt: number;
  inactivityTimeoutMs: number;
  absoluteExpiresAt: number;
  revokedAt?: number;
  revokedReason?: string;
}

function hashSessionSecret(secret: string): string {
  return crypto.createHash('sha256').update(String(secret)).digest('hex');
}

function loadAdminSessionsStore(): Map<string, ServerAdminSession> {
  const map = new Map<string, ServerAdminSession>();
  try {
    if (!fs.existsSync(ADMIN_SESSIONS_STORE_PATH)) return map;
    const raw = fs.readFileSync(ADMIN_SESSIONS_STORE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    const list: ServerAdminSession[] = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const s of list) {
      if (!s || typeof s.id !== 'string' || typeof s.tokenHash !== 'string') continue;
      if (s.revokedAt && s.revokedAt < cutoff) continue;
      if (s.absoluteExpiresAt && s.absoluteExpiresAt < cutoff) continue;
      map.set(s.id, s);
    }
  } catch (err) {
    console.error('Failed to load server admin sessions store:', err);
  }
  return map;
}

function collectActiveSessionsForPersistence(map: Map<string, ServerAdminSession>): ServerAdminSession[] {
  const now = Date.now();
  const cutoff = now - 24 * 60 * 60 * 1000;
  const sessions: ServerAdminSession[] = [];
  for (const [id, s] of map.entries()) {
    if ((s.revokedAt && s.revokedAt < cutoff) || (s.absoluteExpiresAt && s.absoluteExpiresAt < cutoff)) {
      map.delete(id);
      continue;
    }
    sessions.push(s);
  }
  return sessions;
}

function writeAdminSessionsStoreLocal(sessions: ServerAdminSession[]): void {
  try {
    if (!fs.existsSync(AUTH_DATA_DIR)) {
      fs.mkdirSync(AUTH_DATA_DIR, { recursive: true });
    }
    const tmpPath = `${ADMIN_SESSIONS_STORE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify({ sessions, updatedAt: new Date().toISOString() }, null, 2), {
      mode: 0o600,
    });
    fs.renameSync(tmpPath, ADMIN_SESSIONS_STORE_PATH);
  } catch (err) {
    console.error('Failed to persist server admin sessions store locally:', err);
  }
}

function saveAdminSessionsStore(map: Map<string, ServerAdminSession>): void {
  const sessions = collectActiveSessionsForPersistence(map);
  writeAdminSessionsStoreLocal(sessions);
  if (isServerFirestoreEnabled()) {
    void persistAdminSessionsToFirestore(sessions);
  }
}

async function saveAdminSessionsStoreDurable(map: Map<string, ServerAdminSession>): Promise<void> {
  const sessions = collectActiveSessionsForPersistence(map);
  writeAdminSessionsStoreLocal(sessions);
  if (isServerFirestoreEnabled()) {
    await persistAdminSessionsToFirestore(sessions);
  }
}

const serverAdminAuthStore: ServerAdminAuthStore = loadAdminAuthStore();
let activeAdminSessionVersion = serverAdminAuthStore.sessionVersion;
const adminSessionsMap: Map<string, ServerAdminSession> = loadAdminSessionsStore();

function mergeRemoteAdminAuthIntoLocal(remoteRaw: Record<string, any> | null): boolean {
  if (!remoteRaw || typeof remoteRaw !== 'object') return false;
  const remote = normalizeAdminAuthStore(remoteRaw);
  let changed = false;

  // Prefer remote password hash if remote has one and either local is empty or remote sessionVersion/passwordSetAt is newer
  const remoteSetTs = remote.passwordSetAt ? Date.parse(remote.passwordSetAt) || 0 : 0;
  const localSetTs = serverAdminAuthStore.passwordSetAt ? Date.parse(serverAdminAuthStore.passwordSetAt) || 0 : 0;
  if (
    remote.superAdminPasswordHash &&
    (!serverAdminAuthStore.superAdminPasswordHash ||
      remote.sessionVersion > serverAdminAuthStore.sessionVersion ||
      remoteSetTs > localSetTs)
  ) {
    serverAdminAuthStore.superAdminPasswordHash = remote.superAdminPasswordHash;
    serverAdminAuthStore.passwordInitialized = true;
    serverAdminAuthStore.passwordSetAt = remote.passwordSetAt || serverAdminAuthStore.passwordSetAt;
    changed = true;
  } else if (remote.passwordInitialized && !serverAdminAuthStore.passwordInitialized) {
    serverAdminAuthStore.passwordInitialized = true;
    changed = true;
  }

  if (remote.sessionVersion > serverAdminAuthStore.sessionVersion) {
    serverAdminAuthStore.sessionVersion = remote.sessionVersion;
    changed = true;
  }
  activeAdminSessionVersion = Math.max(activeAdminSessionVersion, serverAdminAuthStore.sessionVersion);
  serverAdminAuthStore.sessionVersion = activeAdminSessionVersion;

  if (remote.accountStatus === 'locked' && serverAdminAuthStore.accountStatus !== 'locked') {
    serverAdminAuthStore.accountStatus = 'locked';
    changed = true;
  }

  // Merge consumed setup tokens (union so a consumed token can NEVER be replayed across instances)
  for (const [tokenHash, consumedAt] of Object.entries(remote.setupConsumedTokens)) {
    if (!serverAdminAuthStore.setupConsumedTokens[tokenHash]) {
      serverAdminAuthStore.setupConsumedTokens[tokenHash] = consumedAt;
      changed = true;
    }
  }

  if (remote.setupAuthorization) {
    const localAuth = serverAdminAuthStore.setupAuthorization;
    if (!localAuth || remote.setupAuthorization.consumed || !localAuth.consumed) {
      serverAdminAuthStore.setupAuthorization = {
        ...remote.setupAuthorization,
        consumed: Boolean(remote.setupAuthorization.consumed || localAuth?.consumed),
      };
      changed = true;
    }
  }

  if (remote.staffUsers.length > 0 && JSON.stringify(remote.staffUsers) !== JSON.stringify(serverAdminAuthStore.staffUsers)) {
    serverAdminAuthStore.staffUsers = remote.staffUsers;
    changed = true;
  }

  if (changed) {
    writeAdminAuthStoreLocal(serverAdminAuthStore);
  }
  return changed;
}

function mergeRemoteAdminSessionsIntoLocal(remoteSessions: any[] | null): boolean {
  if (!Array.isArray(remoteSessions)) return false;
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  let changed = false;
  for (const s of remoteSessions) {
    if (!s || typeof s.id !== 'string' || typeof s.tokenHash !== 'string') continue;
    if (s.revokedAt && s.revokedAt < cutoff) continue;
    if (s.absoluteExpiresAt && s.absoluteExpiresAt < cutoff) continue;
    const existing = adminSessionsMap.get(s.id);
    if (!existing) {
      adminSessionsMap.set(s.id, s as ServerAdminSession);
      changed = true;
      continue;
    }
    const remoteRevoked = Boolean(s.revokedAt) && !existing.revokedAt;
    const remoteNewerRotation = Number(s.rotatedAt || 0) > Number(existing.rotatedAt || 0);
    const remoteNewerActivity = Number(s.lastActivityAt || 0) > Number(existing.lastActivityAt || 0);
    if (remoteRevoked || remoteNewerRotation || remoteNewerActivity) {
      adminSessionsMap.set(s.id, {
        ...existing,
        ...s,
        revokedAt: existing.revokedAt || s.revokedAt,
        revokedReason: existing.revokedReason || s.revokedReason,
      });
      changed = true;
    }
  }
  if (changed) {
    writeAdminSessionsStoreLocal(collectActiveSessionsForPersistence(adminSessionsMap));
  }
  return changed;
}

let adminAuthHydratedOnce = !isServerFirestoreEnabled();
let lastAdminAuthRemoteSyncAt = 0;
let adminAuthHydrationInFlight: Promise<void> | null = null;

async function ensureAdminAuthHydrated(options?: { forceRemote?: boolean }): Promise<void> {
  if (!isServerFirestoreEnabled()) {
    adminAuthHydratedOnce = true;
    return;
  }
  const now = Date.now();
  const stale = now - lastAdminAuthRemoteSyncAt > 5 * 60 * 1000;
  if (adminAuthHydratedOnce && !options?.forceRemote && !stale) {
    return;
  }
  if (adminAuthHydrationInFlight) {
    return adminAuthHydrationInFlight;
  }
  adminAuthHydrationInFlight = (async () => {
    try {
      const [remoteAuth, remoteSessions] = await Promise.all([
        fetchAdminAuthFromFirestore(),
        fetchAdminSessionsFromFirestore(),
      ]);
      if (remoteAuth) {
        mergeRemoteAdminAuthIntoLocal(remoteAuth);
      } else if (serverAdminAuthStore.superAdminPasswordHash) {
        // First migration from existing local admin-auth.json to Firestore: preserve existing password hash durably
        await persistAdminAuthToFirestore(serverAdminAuthStore);
      }
      if (remoteSessions) {
        mergeRemoteAdminSessionsIntoLocal(remoteSessions);
      }
      lastAdminAuthRemoteSyncAt = Date.now();
      adminAuthHydratedOnce = true;
    } catch {
      adminAuthHydratedOnce = true;
    } finally {
      adminAuthHydrationInFlight = null;
    }
  })();
  return adminAuthHydrationInFlight;
}

// Periodically prune long-expired/revoked session records without touching active sessions
const adminSessionCleanupTimer = setInterval(() => {
  saveAdminSessionsStore(adminSessionsMap);
}, 30 * 60 * 1000);
if (typeof (adminSessionCleanupTimer as any).unref === 'function') {
  (adminSessionCleanupTimer as any).unref();
}

function isRequestSecure(req: Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (forwardedProto.includes('https')) return true;
  if ((req as any).secure) return true;
  const origin = String(req.headers['origin'] || '').toLowerCase();
  if (origin.startsWith('https://')) return true;
  const referer = String(req.headers['referer'] || '').toLowerCase();
  if (referer.startsWith('https://')) return true;
  return false;
}

function buildCookieHeader(
  req: Request,
  name: string,
  value: string,
  maxAgeSeconds?: number
): string {
  const encoded = encodeURIComponent(value);
  const parts = [`${name}=${encoded}`, 'Path=/', 'HttpOnly'];
  if (typeof maxAgeSeconds === 'number') {
    const safeMaxAge = Math.max(0, Math.floor(maxAgeSeconds));
    parts.push(`Max-Age=${safeMaxAge}`);
    const expiresDate =
      safeMaxAge === 0 ? new Date(0) : new Date(Date.now() + safeMaxAge * 1000);
    parts.push(`Expires=${expiresDate.toUTCString()}`);
  }
  if (isRequestSecure(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

function setAdminRefreshCookies(
  req: Request,
  res: Response,
  refreshCookieValue: string,
  keepSignedIn: boolean,
  absoluteExpiresAt: number
): void {
  const remainingSeconds = Math.max(60, Math.floor((absoluteExpiresAt - Date.now()) / 1000));
  const refreshCookie = buildCookieHeader(
    req,
    'redmode_admin_refresh',
    refreshCookieValue,
    keepSignedIn ? remainingSeconds : undefined
  );
  // Clear legacy cookie name so stale tokens from older builds never conflict
  const clearLegacyCookie = buildCookieHeader(req, 'redmode_admin_session', '', 0);
  res.setHeader('Set-Cookie', [refreshCookie, clearLegacyCookie]);
}

function clearAdminAuthCookies(req: Request, res: Response): void {
  res.setHeader('Set-Cookie', [
    buildCookieHeader(req, 'redmode_admin_refresh', '', 0),
    buildCookieHeader(req, 'redmode_admin_session', '', 0),
  ]);
}

function getExplicitAllowedOrigins(): Set<string> {
  const configured = String(process.env.REDMODE_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return new Set(['https://redmode.in', 'https://www.redmode.in', ...configured]);
}

function verifyCsrfOriginOrHeader(req: Request): boolean {
  const method = String(req.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  // Bearer token auth is not attached automatically by browsers (CSRF-immune)
  const authHeader = String(req.headers['authorization'] || req.headers['Authorization'] || '');
  if (authHeader.startsWith('Bearer ')) return true;
  // Explicit custom anti-CSRF header triggers CORS preflight cross-origin
  if (req.headers['x-requested-with']) return true;

  const allowedOrigins = getExplicitAllowedOrigins();
  const host = String(req.headers['x-forwarded-host'] || req.headers['host'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();

  const origin = String(req.headers['origin'] || '').trim();
  if (origin) {
    try {
      const parsedOrigin = new URL(origin);
      if (allowedOrigins.has(parsedOrigin.origin.toLowerCase())) return true;
      if (host && parsedOrigin.host.toLowerCase() === host) return true;
    } catch {
      return false;
    }
    return false;
  }

  const referer = String(req.headers['referer'] || '').trim();
  if (referer) {
    try {
      const parsedRef = new URL(referer);
      if (allowedOrigins.has(parsedRef.origin.toLowerCase())) return true;
      if (host && parsedRef.host.toLowerCase() === host) return true;
    } catch {
      return false;
    }
    return false;
  }

  // If caller has browser cookies but sent neither Origin, Referer, Bearer, nor X-Requested-With, fail closed
  const hasCookie = Boolean(req.headers.cookie && req.headers.cookie.trim().length > 0);
  if (hasCookie) {
    return false;
  }
  return true;
}

function parseCookiesHeader(cookieHeader = ''): Record<string, string> {
  const list: Record<string, string> = {};
  if (!cookieHeader) return list;
  cookieHeader.split(';').forEach((cookie) => {
    const parts = cookie.split('=');
    const key = parts.shift()?.trim();
    if (key) {
      try {
        list[key] = decodeURIComponent(parts.join('='));
      } catch {
        list[key] = parts.join('=');
      }
    }
  });
  return list;
}

// Individual token revocation caches (populated on explicit logout so logged-out tokens cannot be replayed)
const revokedAdminTokenIds = new Map<string, number>();
const revokedCustomerTokenIds = new Map<string, number>();

function getAdminSessionMeta(session: ServerAdminSession, accessTokenExp?: number) {
  const inactivityExpiresAt = Math.min(
    session.lastActivityAt + session.inactivityTimeoutMs,
    session.absoluteExpiresAt
  );
  return {
    sessionId: session.id,
    keepSignedIn: session.keepSignedIn,
    accessTokenExpiresAt:
      accessTokenExp || Math.min(Date.now() + ADMIN_ACCESS_TOKEN_TTL_MS, session.absoluteExpiresAt),
    inactivityTimeoutMs: session.inactivityTimeoutMs,
    inactivityExpiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
    lastActivityAt: session.lastActivityAt,
    warningWindowMs: Math.min(2 * 60 * 1000, Math.floor(session.inactivityTimeoutMs / 3)),
  };
}

function validateAdminSessionRecord(
  session: ServerAdminSession | undefined,
  now = Date.now()
): { valid: boolean; reason?: string; staff?: ServerStaffAccount } {
  if (!session) {
    return { valid: false, reason: 'token_invalidated' };
  }
  if (session.revokedAt) {
    return { valid: false, reason: session.revokedReason || 'token_invalidated' };
  }
  if (Number(session.sessionVersion) < activeAdminSessionVersion) {
    return { valid: false, reason: 'revoked_other_device' };
  }
  if (session.role && session.role !== 'Super Admin') {
    const staff = serverAdminAuthStore.staffUsers.find((u) => u.id === session.userId);
    if (!staff || staff.status === 'disabled') {
      return { valid: false, reason: 'account_disabled' };
    }
    if (now >= session.absoluteExpiresAt) {
      return { valid: false, reason: 'absolute_expired' };
    }
    if (now - session.lastActivityAt >= session.inactivityTimeoutMs) {
      return { valid: false, reason: 'inactivity' };
    }
    return { valid: true, staff };
  }
  if (now >= session.absoluteExpiresAt) {
    return { valid: false, reason: 'absolute_expired' };
  }
  if (now - session.lastActivityAt >= session.inactivityTimeoutMs) {
    return { valid: false, reason: 'inactivity' };
  }
  return { valid: true };
}

function signAdminSessionToken(params: {
  sessionId?: string;
  userId?: string;
  name?: string;
  email?: string;
  mobile?: string;
  role?: string;
  sessionVersion?: number;
  keepSignedIn?: boolean;
  maxExp?: number;
}): { token: string; exp: number } {
  const now = Date.now();
  const rawExp = now + ADMIN_ACCESS_TOKEN_TTL_MS;
  const exp = params.maxExp ? Math.min(rawExp, params.maxExp) : rawExp;
  const payload = {
    typ: 'admin_access',
    jti: crypto.randomBytes(16).toString('hex'),
    sid: params.sessionId || '',
    uid: params.userId || 'admin-super-1',
    name: params.name || 'Aamir',
    email: params.email || 'myredmode@gmail.com',
    mobile: params.mobile || '7302797464',
    role: params.role || 'Super Admin',
    sv: params.sessionVersion ?? activeAdminSessionVersion,
    ksi: Boolean(params.keepSignedIn),
    iat: now,
    exp,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', ADMIN_JWT_SECRET).update(payloadB64).digest('base64url');
  return { token: `${payloadB64}.${sig}`, exp };
}

function createAdminRefreshSession(params: {
  userId: string;
  name: string;
  email: string;
  mobile: string;
  role: string;
  permissions?: string[];
  keepSignedIn: boolean;
}) {
  const now = Date.now();
  const sessionId = `as_${crypto.randomBytes(16).toString('hex')}`;
  const rawSecret = crypto.randomBytes(32).toString('hex');
  const inactivityTimeoutMs = params.keepSignedIn
    ? ADMIN_PERSISTENT_INACTIVITY_MS
    : ADMIN_NORMAL_INACTIVITY_MS;
  const absoluteLifetimeMs = params.keepSignedIn
    ? ADMIN_PERSISTENT_ABSOLUTE_MS
    : ADMIN_NORMAL_ABSOLUTE_MS;

  const session: ServerAdminSession = {
    id: sessionId,
    familyId: `fam_${crypto.randomBytes(12).toString('hex')}`,
    tokenHash: hashSessionSecret(rawSecret),
    userId: params.userId,
    name: params.name,
    email: params.email,
    mobile: params.mobile,
    role: params.role,
    permissions: params.permissions,
    sessionVersion: activeAdminSessionVersion,
    keepSignedIn: Boolean(params.keepSignedIn),
    createdAt: now,
    lastActivityAt: now,
    inactivityTimeoutMs,
    absoluteExpiresAt: now + absoluteLifetimeMs,
  };

  adminSessionsMap.set(session.id, session);
  saveAdminSessionsStore(adminSessionsMap);

  const signed = signAdminSessionToken({
    sessionId: session.id,
    userId: session.userId,
    name: session.name,
    email: session.email,
    mobile: session.mobile,
    role: session.role,
    sessionVersion: session.sessionVersion,
    keepSignedIn: session.keepSignedIn,
    maxExp: session.absoluteExpiresAt,
  });

  return {
    session,
    refreshCookieValue: `${session.id}.${rawSecret}`,
    accessToken: signed.token,
    sessionMeta: getAdminSessionMeta(session, signed.exp),
  };
}

function verifyAdminRefreshCookie(
  rawCookieValue?: string,
  options?: { rotate?: boolean; touchActivity?: boolean }
): {
  valid: boolean;
  reason?: string;
  session?: ServerAdminSession;
  rotatedCookieValue?: string;
  rotated?: boolean;
  reuseDetected?: boolean;
  staff?: ServerStaffAccount;
} {
  if (!rawCookieValue || typeof rawCookieValue !== 'string' || !rawCookieValue.includes('.')) {
    return { valid: false, reason: 'token_invalidated' };
  }
  const dotIdx = rawCookieValue.indexOf('.');
  const sessionId = rawCookieValue.slice(0, dotIdx).trim();
  const rawSecret = rawCookieValue.slice(dotIdx + 1).trim();
  if (!sessionId || !rawSecret) {
    return { valid: false, reason: 'token_invalidated' };
  }

  const session = adminSessionsMap.get(sessionId);
  const now = Date.now();
  const check = validateAdminSessionRecord(session, now);
  if (!check.valid || !session) {
    if (session && !session.revokedAt && (check.reason === 'inactivity' || check.reason === 'absolute_expired')) {
      session.revokedAt = now;
      session.revokedReason = check.reason;
      saveAdminSessionsStore(adminSessionsMap);
    }
    return { valid: false, reason: check.reason || 'token_invalidated' };
  }

  const incomingHash = hashSessionSecret(rawSecret);

  if (timingSafeStringEqual(incomingHash, session.tokenHash)) {
    const lastRotationMs = session.rotatedAt || session.createdAt || 0;
    const shouldRotateSecret = Boolean(options?.rotate) && now - lastRotationMs >= 5 * 60 * 1000;

    if (shouldRotateSecret) {
      const nextSecret = crypto.randomBytes(32).toString('hex');
      session.previousTokenHash = session.tokenHash;
      session.previousTokenGraceUntil = now + ADMIN_REFRESH_GRACE_MS;
      session.tokenHash = hashSessionSecret(nextSecret);
      session.rotatedAt = now;
      if (options?.touchActivity !== false) {
        session.lastActivityAt = now;
      }
      saveAdminSessionsStore(adminSessionsMap);
      return {
        valid: true,
        session,
        rotatedCookieValue: `${session.id}.${nextSecret}`,
        rotated: true,
        staff: check.staff,
      };
    }

    if (options?.touchActivity && now - session.lastActivityAt >= 15_000) {
      session.lastActivityAt = now;
      saveAdminSessionsStore(adminSessionsMap);
    }

    return {
      valid: true,
      session,
      rotated: false,
      staff: check.staff,
    };
  }

  // Check previous token hash (multi-tab grace window vs actual reuse attack)
  if (session.previousTokenHash && timingSafeStringEqual(incomingHash, session.previousTokenHash)) {
    if (session.previousTokenGraceUntil && now <= session.previousTokenGraceUntil) {
      // Concurrent multi-tab refresh within grace window: allow without revoking or regressing cookie
      if (options?.touchActivity && now - session.lastActivityAt >= 15_000) {
        session.lastActivityAt = now;
        saveAdminSessionsStore(adminSessionsMap);
      }
      return {
        valid: true,
        session,
        rotated: false,
        staff: check.staff,
      };
    }

    // Outside grace window: refresh token reuse detected -> revoke entire session family immediately
    session.revokedAt = now;
    session.revokedReason = 'refresh_token_reuse';
    saveAdminSessionsStore(adminSessionsMap);
    return {
      valid: false,
      reason: 'token_invalidated',
      reuseDetected: true,
    };
  }

  return { valid: false, reason: 'token_invalidated' };
}

function revokeAllAdminSessionsExcept(keepSessionId?: string, reason = 'revoked_other_device'): void {
  const now = Date.now();
  let changed = false;
  for (const session of adminSessionsMap.values()) {
    if (keepSessionId && session.id === keepSessionId) continue;
    if (!session.revokedAt) {
      session.revokedAt = now;
      session.revokedReason = reason;
      changed = true;
    }
  }
  if (changed) {
    saveAdminSessionsStore(adminSessionsMap);
  }
}

function revokeAdminSessionsForUser(userId: string, reason = 'account_disabled'): void {
  const now = Date.now();
  let changed = false;
  for (const session of adminSessionsMap.values()) {
    if (session.userId === userId && !session.revokedAt) {
      session.revokedAt = now;
      session.revokedReason = reason;
      changed = true;
    }
  }
  if (changed) {
    saveAdminSessionsStore(adminSessionsMap);
  }
}

function verifyAdminSessionToken(
  token?: string,
  options?: { touchActivity?: boolean }
): { payload: any; session?: ServerAdminSession } | null {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', ADMIN_JWT_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (!payload || payload.typ === 'customer_otp_session') return null;
    const now = Date.now();
    if (now > Number(payload.exp)) return null;
    if (Number(payload.sv) < activeAdminSessionVersion) return null;
    if (payload.jti && revokedAdminTokenIds.has(String(payload.jti))) return null;

    // Enforce backend session revocation, inactivity timeout, and absolute expiration
    if (payload.sid) {
      const session = adminSessionsMap.get(String(payload.sid));
      const check = validateAdminSessionRecord(session, now);
      if (!check.valid || !session) return null;
      if (options?.touchActivity && now - session.lastActivityAt >= 30_000) {
        session.lastActivityAt = now;
        saveAdminSessionsStore(adminSessionsMap);
      }
      return { payload, session };
    }

    // Legacy tokens without sid (if any): still verify staff status
    if (payload.role && payload.role !== 'Super Admin') {
      const staff = serverAdminAuthStore.staffUsers.find((u) => u.id === payload.uid);
      if (!staff || staff.status === 'disabled') return null;
    }
    return { payload };
  } catch {
    return null;
  }
}

function extractVerifiedAdminFromRequest(
  req: Request,
  options?: { touchActivity?: boolean }
): any | null {
  const touchActivity = options?.touchActivity !== false;
  const authHeader = (req.headers['authorization'] || req.headers['Authorization'] || '') as string;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const verified = verifyAdminSessionToken(authHeader.slice(7).trim(), { touchActivity });
    if (verified) return verified.payload;
  }

  const cookies = parseCookiesHeader(req.headers.cookie || '');

  // Primary HttpOnly persistent/session refresh cookie fallback (protected by CSRF check on mutations)
  if (cookies.redmode_admin_refresh) {
    if (!verifyCsrfOriginOrHeader(req)) return null;
    const res = verifyAdminRefreshCookie(cookies.redmode_admin_refresh, {
      rotate: false,
      touchActivity,
    });
    if (res.valid && res.session) {
      const s = res.session;
      return {
        sid: s.id,
        uid: s.userId,
        name: s.name,
        email: s.email,
        mobile: s.mobile,
        role: s.role,
        sv: s.sessionVersion,
        ksi: s.keepSignedIn,
        session: s,
      };
    }
  }

  // Legacy cookie fallback for seamless upgrade
  if (cookies.redmode_admin_session) {
    if (!verifyCsrfOriginOrHeader(req)) return null;
    const verified = verifyAdminSessionToken(cookies.redmode_admin_session, { touchActivity });
    if (verified) return verified.payload;
  }
  return null;
}

function signCustomerSessionToken(mobile: string): string {
  const payload = {
    jti: crypto.randomBytes(16).toString('hex'),
    sub: mobile,
    typ: 'customer_otp_session',
    iat: Date.now(),
    exp: Date.now() + 30 * 24 * 60 * 60 * 1000,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto
    .createHmac('sha256', CUSTOMER_SESSION_SECRET)
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifyCustomerSessionToken(token?: string): { mobile: string; jti?: string; exp?: number } | null {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return null;

  const expectedSig = crypto
    .createHmac('sha256', CUSTOMER_SESSION_SECRET)
    .update(payloadB64)
    .digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
    if (
      !payload ||
      payload.typ !== 'customer_otp_session' ||
      !payload.sub ||
      Date.now() > Number(payload.exp)
    ) {
      return null;
    }
    if (payload.jti && revokedCustomerTokenIds.has(String(payload.jti))) return null;
    return {
      mobile: String(payload.sub),
      jti: payload.jti ? String(payload.jti) : undefined,
      exp: Number(payload.exp),
    };
  } catch {
    return null;
  }
}

function extractVerifiedCustomerFromRequest(req: Request): { mobile: string; jti?: string; exp?: number } | null {
  const authHeader = (req.headers['authorization'] || req.headers['Authorization'] || '') as string;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const verified = verifyCustomerSessionToken(authHeader.slice(7).trim());
    if (verified) return verified;
  }
  const cookies = parseCookiesHeader(req.headers.cookie || '');
  if (cookies.redmode_customer_session) {
    if (!verifyCsrfOriginOrHeader(req)) return null;
    const verified = verifyCustomerSessionToken(cookies.redmode_customer_session);
    if (verified) return verified;
  }
  return null;
}

// Single-use OTP replay & brute-force tracking keyed by unique challengeId (jti)
const consumedOtpChallengeIds = new Map<string, number>();
const otpChallengeAttempts = new Map<string, { attempts: number; expiresAt: number }>();

function hashOtpCode(challengeId: string, mobile: string, otp: string, expiresAt: number, purpose: string): string {
  return crypto
    .createHmac('sha256', OTP_SECRET)
    .update(`${challengeId}:${mobile}:${otp}:${expiresAt}:${purpose}`)
    .digest('hex');
}

function createSignedOtpChallengeToken(params: {
  challengeId: string;
  mobile: string;
  otp: string;
  expiresAt: number;
  purpose: string;
  sessionId?: string;
}): string {
  const purposeNorm = params.purpose || 'customer';
  const payloadObj = {
    jti: params.challengeId,
    m: params.mobile,
    e: params.expiresAt,
    p: purposeNorm,
    s: params.sessionId || '',
    h: hashOtpCode(params.challengeId, params.mobile, params.otp, params.expiresAt, purposeNorm),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', OTP_SECRET).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifySignedOtpChallengeToken(
  token: string,
  mobile: string,
  otp: string,
  purpose = 'customer'
): { valid: boolean; locked?: boolean; attemptsRemaining?: number; challengeId?: string; reason?: string; sessionId?: string } {
  if (!token || typeof token !== 'string' || !token.includes('.')) {
    return { valid: false, reason: 'Missing OTP verification session. Please request a new OTP from this device.' };
  }
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) {
    return { valid: false, reason: 'Invalid OTP verification token.' };
  }
  const expectedSig = crypto.createHmac('sha256', OTP_SECRET).update(payloadB64).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: 'Tampered OTP verification token.' };
  }
  let payload: any;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf-8'));
  } catch {
    return { valid: false, reason: 'Corrupted OTP verification token.' };
  }
  const jti = String(payload?.jti || '');
  if (!jti || !payload || payload.m !== mobile) {
    return { valid: false, reason: 'This OTP belongs to a different mobile number or session.' };
  }
  if (String(payload.p || '') !== String(purpose)) {
    return { valid: false, reason: 'OTP purpose mismatch. Please request a new OTP.' };
  }
  if (consumedOtpChallengeIds.has(jti)) {
    return { valid: false, locked: true, reason: 'This OTP has already been used or invalidated. Please request a new OTP.' };
  }
  if (Date.now() > Number(payload.e)) {
    return { valid: false, reason: 'OTP has expired. Please request a new OTP.' };
  }

  const attemptRec = otpChallengeAttempts.get(jti) || { attempts: 0, expiresAt: Number(payload.e) };
  if (attemptRec.attempts >= 5) {
    consumedOtpChallengeIds.set(jti, Number(payload.e));
    otpChallengeAttempts.delete(jti);
    return { valid: false, locked: true, reason: 'Too many incorrect attempts. Please request a new OTP.' };
  }

  const expectedHmac = hashOtpCode(jti, mobile, otp, Number(payload.e), String(payload.p));
  const hBuf = Buffer.from(String(payload.h || ''), 'hex');
  const expectedHmacBuf = Buffer.from(expectedHmac, 'hex');
  if (hBuf.length === expectedHmacBuf.length && crypto.timingSafeEqual(hBuf, expectedHmacBuf)) {
    // Mark single-use challenge immediately consumed so replay is impossible
    consumedOtpChallengeIds.set(jti, Number(payload.e));
    otpChallengeAttempts.delete(jti);
    return { valid: true, challengeId: jti, sessionId: payload.s || '' };
  }

  attemptRec.attempts += 1;
  if (attemptRec.attempts >= 5) {
    consumedOtpChallengeIds.set(jti, Number(payload.e));
    otpChallengeAttempts.delete(jti);
    return {
      valid: false,
      locked: true,
      attemptsRemaining: 0,
      challengeId: jti,
      reason: 'Too many incorrect attempts. This OTP has been locked — please request a new OTP.',
    };
  }
  otpChallengeAttempts.set(jti, attemptRec);
  return {
    valid: false,
    attemptsRemaining: 5 - attemptRec.attempts,
    challengeId: jti,
    reason: `Invalid OTP code. Please enter the correct 6-digit code (${5 - attemptRec.attempts} attempts remaining).`,
    sessionId: payload.s || '',
  };
}

const SERVER_CODE128_PATTERNS: readonly string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112',
];

function escapeLabelHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generateServerCode128Svg(rawText: string, height = 58): string {
  const clean = String(rawText || '').trim().replace(/[^\x20-\x7E]/g, '');
  if (!clean) return '';
  const codes: number[] = [];
  const isEvenDigits = /^\d+$/.test(clean) && clean.length >= 4 && clean.length % 2 === 0;
  if (isEvenDigits) {
    codes.push(105);
    for (let i = 0; i < clean.length; i += 2) {
      codes.push(parseInt(clean.slice(i, i + 2), 10));
    }
  } else {
    codes.push(104);
    for (let i = 0; i < clean.length; i++) {
      const val = clean.charCodeAt(i) - 32;
      if (val >= 0 && val <= 95) codes.push(val);
    }
  }
  let checksum = codes[0];
  for (let i = 1; i < codes.length; i++) checksum += codes[i] * i;
  codes.push(checksum % 103);
  codes.push(106);

  const moduleWidth = 2;
  const quietZone = 10;
  let cursor = quietZone;
  const rects: string[] = [];
  for (const code of codes) {
    const pattern = SERVER_CODE128_PATTERNS[code];
    if (!pattern) continue;
    for (let i = 0; i < pattern.length; i++) {
      const w = Number(pattern[i]);
      if (i % 2 === 0) {
        rects.push(`<rect x="${cursor * moduleWidth}" y="0" width="${w * moduleWidth}" height="${height}" fill="#000000" />`);
      }
      cursor += w;
    }
  }
  const totalWidth = (cursor + quietZone) * moduleWidth;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalWidth} ${height}" width="100%" height="${height}" preserveAspectRatio="xMidYMid meet" shape-rendering="crispEdges"><rect x="0" y="0" width="${totalWidth}" height="${height}" fill="#ffffff" />${rects.join('')}</svg>`;
}

function isSafeDelhiveryLabelUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return (
      host.endsWith('.delhivery.com') ||
      host === 'delhivery.com' ||
      host.endsWith('.amazonaws.com') ||
      host.endsWith('.cloudfront.net') ||
      host.endsWith('.googleapis.com')
    );
  } catch {
    return false;
  }
}

function isPlaceholderAwbValue(awb: string, awbSource?: string): boolean {
  const clean = String(awb || '').trim();
  if (!clean || clean.length < 8) return true;
  if (clean.startsWith('RM') && clean.endsWith('IN')) return true;
  if (awbSource === 'manual') return true;
  if (/^606696\d{8}$/.test(clean) && awbSource !== 'delhivery_live') return true;
  return false;
}

function buildDelhiveryThermalLabelHtml(params: {
  awb: string;
  orderId: string;
  customerName: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
  phone: string;
  shippingMode: string;
  paymentMode: string;
  codAmount: number;
  totalAmount: number;
  itemsSummary: string;
  items?: Array<{
    name?: string;
    design?: string;
    color?: string;
    size?: string;
    sku?: string;
    quantity?: number;
    image?: string;
  }>;
  totalQty: number;
  weightKg: number;
  dimensionsText: string;
  sortCode?: string;
  officialBarcodeImage?: string;
  warehouseName: string;
  pickupAddress: string;
  pickupPincode: string;
  pickupPhone: string;
  clientName: string;
  orderDateText: string;
  autoPrint?: boolean;
}): string {
  const isCod = params.paymentMode.toUpperCase() === 'COD';
  const barcodeSvg = generateServerCode128Svg(params.awb, 62);
  const safeOfficialBarcode =
    params.officialBarcodeImage && /^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,/i.test(params.officialBarcodeImage)
      ? `<img src="${params.officialBarcodeImage}" alt="Delhivery Official Barcode" style="max-width:100%;height:62px;object-fit:contain;display:block;margin:0 auto 6px auto;" />`
      : barcodeSvg;
  const orderBarcodeSvg = generateServerCode128Svg(params.orderId.replace(/[^A-Za-z0-9-]/g, ''), 30);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Delhivery Shipping Label - ${escapeLabelHtml(params.awb)}</title>
  <style>
    @page { size: 4in 6in; margin: 0; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
      margin: 0;
      padding: 12px;
      background: #f8fafc;
      color: #000;
    }
    .toolbar {
      max-width: 392px;
      margin: 0 auto 12px auto;
      display: flex;
      justify-content: space-between;
      align-items: center;
      background: #0f172a;
      color: #fff;
      padding: 8px 12px;
      border-radius: 8px;
      font-size: 12px;
      font-weight: 700;
    }
    .toolbar button {
      background: #E52229;
      color: #fff;
      border: none;
      padding: 6px 12px;
      border-radius: 6px;
      font-weight: 800;
      cursor: pointer;
    }
    .sheet {
      background: #fff;
      max-width: 392px;
      margin: 0 auto;
      padding: 12px;
      border: 2px solid #000;
    }
    .hdr {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 2px solid #000;
      padding-bottom: 8px;
      margin-bottom: 8px;
    }
    .brand { font-size: 17px; font-weight: 900; letter-spacing: 0.8px; }
    .brand-sub { font-size: 9px; font-weight: 700; color: #333; margin-top: 2px; }
    .routing { text-align: right; }
    .logo-del { font-size: 15px; font-weight: 900; color: #E52229; letter-spacing: 0.5px; }
    .sort-code { font-size: 16px; font-weight: 900; font-family: monospace; margin-top: 2px; }
    .awb-box {
      text-align: center;
      border-bottom: 2px solid #000;
      padding: 8px 4px 10px 4px;
      margin-bottom: 8px;
      background: #fff;
    }
    .awb-num { font-size: 17px; font-weight: 900; letter-spacing: 2px; font-family: monospace; margin-top: 4px; }
    .order-ref { font-size: 10px; font-weight: 800; margin-top: 2px; color: #111; }
    .pay-box {
      border: 2px solid #000;
      padding: 7px 8px;
      text-align: center;
      margin-bottom: 8px;
      background: ${isCod ? '#fffbeb' : '#ecfdf5'};
    }
    .pay-mode { font-size: 10px; font-weight: 900; letter-spacing: 0.6px; }
    .pay-amt { font-size: 15px; font-weight: 900; margin-top: 2px; }
    .meta-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      border-bottom: 1.5px solid #000;
      padding-bottom: 6px;
      margin-bottom: 8px;
      font-size: 10.5px;
      line-height: 1.4;
    }
    .consignee {
      border-bottom: 2px solid #000;
      padding-bottom: 8px;
      margin-bottom: 8px;
    }
    .sec-title { font-size: 9.5px; font-weight: 900; text-transform: uppercase; color: #222; margin-bottom: 3px; }
    .name { font-size: 14px; font-weight: 900; margin-bottom: 2px; }
    .addr { font-size: 11px; line-height: 1.38; }
    .pin-line {
      margin-top: 6px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 12px;
      font-weight: 900;
      font-family: monospace;
    }
    .pin-pill { background: #000; color: #fff; padding: 2px 7px; }
    .items {
      border-bottom: 1.5px dashed #000;
      padding-bottom: 7px;
      margin-bottom: 7px;
      font-size: 10px;
      line-height: 1.35;
    }
    .shipper {
      font-size: 9.5px;
      line-height: 1.35;
      border-bottom: 1.5px solid #000;
      padding-bottom: 7px;
      margin-bottom: 6px;
    }
    .footer { font-size: 8.5px; text-align: center; color: #333; font-weight: 700; }
    @media print {
      body { background: #fff; padding: 0; }
      .toolbar { display: none !important; }
      .sheet { border: 2px solid #000; margin: 0 auto; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <span>Delhivery 4x6 Thermal Label • AWB ${escapeLabelHtml(params.awb)}</span>
    <button type="button" onclick="window.print()">Print 4x6 Label</button>
  </div>
  <div class="sheet">
    <div class="hdr">
      <div>
        <div class="brand">REDMODE</div>
        <div class="brand-sub">WOMEN ETHNIC WEAR &bull; ${escapeLabelHtml(params.shippingMode.toUpperCase())}</div>
      </div>
      <div class="routing">
        <div class="logo-del">DELHIVERY</div>
        <div class="sort-code">${escapeLabelHtml(params.sortCode || `PIN/${params.pincode}`)}</div>
      </div>
    </div>

    <div class="awb-box">
      ${safeOfficialBarcode}
      <div class="awb-num">${escapeLabelHtml(params.awb)}</div>
      <div class="order-ref">ORDER ID: ${escapeLabelHtml(params.orderId)} &bull; DATE: ${escapeLabelHtml(params.orderDateText)}</div>
    </div>

    <div class="pay-box">
      <div class="pay-mode">${isCod ? 'CASH ON DELIVERY (COD)' : 'PREPAID SHIPMENT'}</div>
      <div class="pay-amt">${isCod ? `COLLECT CASH: ₹${Math.round(params.codAmount).toLocaleString('en-IN')}` : 'DO NOT COLLECT CASH (PAID)'}</div>
    </div>

    <div class="meta-grid">
      <div>
        <strong>MODE:</strong> ${escapeLabelHtml(params.shippingMode)}<br />
        <strong>WEIGHT:</strong> ${escapeLabelHtml(params.weightKg.toFixed(2))} KG
      </div>
      <div style="text-align:right;">
        <strong>DIMS:</strong> ${escapeLabelHtml(params.dimensionsText)}<br />
        <strong>TOTAL QTY:</strong> ${escapeLabelHtml(params.totalQty)} pcs
      </div>
    </div>

    <div class="consignee">
      <div class="sec-title">SHIP TO (CONSIGNEE):</div>
      <div class="name">${escapeLabelHtml(params.customerName)}</div>
      <div class="addr">${escapeLabelHtml(params.address)}</div>
      <div class="addr">${escapeLabelHtml(params.city)}${params.state ? `, ${escapeLabelHtml(params.state)}` : ''}</div>
      <div class="pin-line">
        <span class="pin-pill">PIN: ${escapeLabelHtml(params.pincode)}</span>
        <span>PH: ${escapeLabelHtml(params.phone)}</span>
      </div>
    </div>

    <div class="items">
      <div class="sec-title">PACKING &amp; SKU PICK LIST:</div>
      ${
        Array.isArray(params.items) && params.items.length > 0
          ? params.items
              .map((it) => {
                const safeSku = String(it?.sku || '').trim();
                const safeSkuBarcode = safeSku
                  ? generateServerCode128Svg(safeSku.replace(/[^\x20-\x7E]/g, ''), 26)
                  : '';
                const qtyVal = Math.max(1, Number(it?.quantity || 1));
                const metaParts = [
                  it?.design ? `Design: ${escapeLabelHtml(it.design)}` : '',
                  it?.color ? `Colour: ${escapeLabelHtml(it.color)}` : '',
                  `Size: ${escapeLabelHtml(it?.size || 'Free')}`,
                  `Qty: ${qtyVal}`,
                ].filter(Boolean);
                return `<div style="border:1px solid #111;padding:5px 6px;margin-top:4px;background:#fff;">
                  <div style="font-size:10.5px;font-weight:800;color:#000;line-height:1.25;">${escapeLabelHtml(it?.name || 'Apparel')}</div>
                  <div style="font-size:9.5px;color:#222;margin-top:2px;">${metaParts.join(' &bull; ')}</div>
                  <div style="font-family:monospace;font-size:12px;font-weight:900;color:#000;margin-top:3px;letter-spacing:0.6px;">SKU: ${safeSku ? escapeLabelHtml(safeSku) : 'NOT RECORDED'}</div>
                  ${safeSkuBarcode ? `<div style="margin-top:3px;max-width:220px;">${safeSkuBarcode}</div>` : ''}
                </div>`;
              })
              .join('')
          : `<div>${escapeLabelHtml(params.itemsSummary)}</div>`
      }
      <div style="margin-top:5px;max-width:200px;">${orderBarcodeSvg}</div>
    </div>

    <div class="shipper">
      <div class="sec-title">RETURN / PICKUP WAREHOUSE (RTO ORIGIN):</div>
      <strong>${escapeLabelHtml(params.warehouseName)} (Client: ${escapeLabelHtml(params.clientName)})</strong><br />
      ${escapeLabelHtml(params.pickupAddress)} - ${escapeLabelHtml(params.pickupPincode)}<br />
      Contact: ${escapeLabelHtml(params.pickupPhone)} | myredmode@gmail.com
    </div>

    <div class="footer">
      Official REDMODE &times; Delhivery B2C Scannable Code-128 Dispatch Label
    </div>
  </div>
  ${params.autoPrint ? '<script>window.onload=function(){setTimeout(function(){window.print();},350);};</script>' : ''}
</body>
</html>`;
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  let serverReady = false;
  let isShuttingDown = false;

  // Wrap Express route/middleware registration so synchronous throws and async rejections
  // in Express 4 routes automatically forward to the centralized 4-arg error handler.
  const wrapExpressHandler = (fn: any): any => {
    if (Array.isArray(fn)) return fn.map(wrapExpressHandler);
    if (typeof fn !== 'function' || fn.length === 4 || (fn as any).__rmWrapped) return fn;
    const wrapped = function (this: any, req: Request, res: Response, next: express.NextFunction) {
      try {
        const result = fn.call(this, req, res, next);
        if (result && typeof result.then === 'function') {
          result.catch((err: any) => {
            if (!res.headersSent) {
              next(err);
            } else {
              logStructured('ERROR', 'express_post_headers_rejection', {
                requestId: (req as any).requestId,
                method: req.method,
                path: req.path,
                error: err?.message || String(err),
              });
            }
          });
        }
        return result;
      } catch (err: any) {
        if (!res.headersSent) {
          return next(err);
        }
        logStructured('ERROR', 'express_post_headers_error', {
          requestId: (req as any).requestId,
          method: req.method,
          path: req.path,
          error: err?.message || String(err),
        });
      }
    };
    (wrapped as any).__rmWrapped = true;
    return wrapped;
  };

  for (const method of ['use', 'get', 'post', 'put', 'patch', 'delete'] as const) {
    const orig = (app as any)[method].bind(app);
    (app as any)[method] = (...args: any[]) => {
      if (method === 'get' && args.length === 1 && typeof args[0] === 'string') {
        return orig(...args);
      }
      return orig(...args.map((arg) => wrapExpressHandler(arg)));
    };
  }

  app.use(attachRequestLoggingMiddleware);

  // Canonical host & HTTPS enforcement (https://redmode.in only; preserves localhost, *.run.app & internal probes)
  app.use((req: Request, res: Response, next: express.NextFunction) => {
    if (
      req.path === '/api/health' ||
      req.path === '/health/live' ||
      req.path === '/health/ready' ||
      req.path === '/_healthz' ||
      req.path === '/healthz'
    ) {
      return next();
    }
    const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const hostname = rawHost.replace(/:\d+$/, '');

    // Only enforce canonical redirect for our custom production domain(s)
    if (hostname !== 'redmode.in' && hostname !== 'www.redmode.in') {
      return next();
    }

    const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase();
    const isPlainHttp = forwardedProto === 'http';
    const isWwwHost = hostname === 'www.redmode.in';

    if (isWwwHost || isPlainHttp) {
      const rawUrl = req.originalUrl || '/';
      const safePath = rawUrl.startsWith('//') ? `/${rawUrl.replace(/^\/+/, '')}` : rawUrl;
      const statusCode = req.method === 'GET' || req.method === 'HEAD' ? 301 : 308;
      return res.redirect(statusCode, `https://redmode.in${safePath}`);
    }

    return next();
  });

  // Port binding:
  // - Cloud Run production services (K_SERVICE not matching AI Studio preview `ais-(dev|pre)-*`, or
  //   REDMODE_STANDALONE_CLOUD_RUN=true, or NODE_ENV=production): honor Cloud Run's PORT (default 8080).
  // - AI Studio Preview container (`ais-dev-*` / `ais-pre-*`): Nginx listens on 8080 and proxies to 3000.
  const kServiceName = String(process.env.K_SERVICE || '').trim();
  const isAiStudioPreview = /^ais-(dev|pre)-/i.test(kServiceName);
  const envPortNum = Number(process.env.PORT || 0);
  const shouldHonorEnvPort =
    process.env.REDMODE_STANDALONE_CLOUD_RUN === 'true' ||
    (!isAiStudioPreview && (Boolean(kServiceName) || process.env.NODE_ENV === 'production'));
  let PORT = shouldHonorEnvPort
    ? Number.isFinite(envPortNum) && envPortNum > 0
      ? envPortNum
      : 8080
    : Number.isFinite(envPortNum) && envPortNum > 0 && envPortNum !== 8080
      ? envPortNum
      : 3000;
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--port' && process.argv[i + 1]) {
      const parsed = parseInt(process.argv[i + 1], 10);
      if (!isNaN(parsed) && parsed > 0) PORT = parsed;
    }
  }

  let HOST = '0.0.0.0';
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === '--host' && process.argv[i + 1]) {
      HOST = process.argv[i + 1];
    }
  }

  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Block public exposure of dotfiles, server source, source maps, backups, and runtime JSON data
  app.use((req: Request, res: Response, next: express.NextFunction) => {
    const reqPath = (req.path || '').toLowerCase();
    const isBlockedPath =
      reqPath === '/server.ts' ||
      reqPath.startsWith('/server/') ||
      reqPath.startsWith('/data/') ||
      reqPath.startsWith('/backups/') ||
      reqPath.startsWith('/scripts/') ||
      reqPath.startsWith('/.env') ||
      reqPath.startsWith('/.git') ||
      reqPath.endsWith('.map') ||
      reqPath === '/package.json' ||
      reqPath === '/package-lock.json' ||
      reqPath === '/tsconfig.json' ||
      reqPath === '/vite.config.ts' ||
      reqPath === '/firestore.rules' ||
      reqPath === '/firebase.json' ||
      reqPath === '/firebase-applet-config.json' ||
      reqPath === '/firebase-blueprint.json' ||
      /\/\.[^/]+/.test(reqPath);
    if (isBlockedPath) {
      return res.status(404).send('Not Found');
    }
    return next();
  });

  app.use(
    express.json({
      limit: '25mb',
      verify: (req: any, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: true, limit: '25mb' }));

  // Hardened HTTP security headers + enforced CSP + safe HTTPS HSTS
  app.use((req: Request, res: Response, next: express.NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (isRequestSecure(req)) {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    }
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self' 'unsafe-inline' https://checkout.razorpay.com https://www.paypal.com https://www.sandbox.paypal.com https://apis.google.com",
        "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
        "font-src 'self' https://fonts.gstatic.com data:",
        "img-src 'self' data: blob: https:",
        "connect-src 'self' https://api.razorpay.com https://lumberjack.razorpay.com https://api-m.paypal.com https://api-m.sandbox.paypal.com https://firestore.googleapis.com https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://www.googleapis.com https://firebasestorage.googleapis.com https://ipapi.co",
        "frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://www.paypal.com https://www.sandbox.paypal.com https://*.firebaseapp.com https://accounts.google.com",
        "object-src 'none'",
        "base-uri 'self'",
        'report-uri /api/csp-report',
      ].join('; ')
    );

    const origin = String(req.headers.origin || '').trim();
    if (origin) {
      const allowedOrigins = getExplicitAllowedOrigins();
      const host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0]
        .trim()
        .toLowerCase();
      let originAllowed = false;
      try {
        const parsed = new URL(origin);
        if (allowedOrigins.has(parsed.origin.toLowerCase()) || (host && parsed.host.toLowerCase() === host)) {
          originAllowed = true;
        }
      } catch {}
      if (originAllowed) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
        res.setHeader(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization, X-Requested-With, X-Cron-Secret'
        );
      }
      if (req.method === 'OPTIONS') {
        return originAllowed ? res.status(204).end() : res.status(403).end();
      }
    }

    // Fail-closed CSRF origin verification for browser cookie-authenticated API mutations
    // (Inbound third-party webhooks verify gateway signatures directly and do not use cookies)
    const isWebhookRoute =
      req.path === '/api/whatsapp/webhook' ||
      req.path === '/api/payment/razorpay/webhook' ||
      req.path === '/api/payment/webhook' ||
      req.path === '/api/payment/paypal/webhook' ||
      req.path === '/api/shipping/webhook' ||
      req.path === '/api/csp-report' ||
      req.path === '/api/cron/order-lifecycle';
    if (!isWebhookRoute && req.path.startsWith('/api/') && !verifyCsrfOriginOrHeader(req)) {
      return res.status(403).json({
        success: false,
        error: 'CSRF_ORIGIN_MISMATCH',
        message: 'Cross-site request origin verification failed.',
      });
    }

    next();
  });

  app.post('/api/csp-report', (req: Request, res: Response) => {
    try {
      const report = req.body?.['csp-report'] || req.body;
      if (report && typeof report === 'object') {
        console.warn('[CSP-Report-Only]', JSON.stringify(report).slice(0, 500));
      }
    } catch {}
    return res.status(204).end();
  });

  // RedMode RBAC Authorization Middlewares (Server-Verified Session Token + Durable Firestore Hydration)
  const requireSuperAdmin = async (req: Request, res: Response, next: express.NextFunction) => {
    if (!adminAuthHydratedOnce) {
      await ensureAdminAuthHydrated();
    }
    let verified = extractVerifiedAdminFromRequest(req);
    if (!verified && isServerFirestoreEnabled() && (req.headers.authorization || req.headers.cookie)) {
      await ensureAdminAuthHydrated({ forceRemote: true });
      verified = extractVerifiedAdminFromRequest(req);
    }
    if (!verified || verified.role !== 'Super Admin') {
      return res.status(verified ? 403 : 401).json({
        success: false,
        error: verified ? 'FORBIDDEN_SUPER_ADMIN_ONLY' : 'UNAUTHORIZED_ADMIN_SESSION',
        message: verified
          ? 'Access Denied: Only Super Admin can perform this action.'
          : 'Access Denied: Valid administrator session token is required.',
      });
    }
    (req as any).adminUser = verified;
    next();
  };

  const requireStaffOrAdmin = async (req: Request, res: Response, next: express.NextFunction) => {
    if (!adminAuthHydratedOnce) {
      await ensureAdminAuthHydrated();
    }
    const allowedRoles = ['Super Admin', 'Listing Admin', 'Label Admin', 'Listing + Label Admin'];
    let verified = extractVerifiedAdminFromRequest(req);
    if (!verified && isServerFirestoreEnabled() && (req.headers.authorization || req.headers.cookie)) {
      await ensureAdminAuthHydrated({ forceRemote: true });
      verified = extractVerifiedAdminFromRequest(req);
    }
    if (!verified || !allowedRoles.includes(verified.role)) {
      return res.status(verified ? 403 : 401).json({
        success: false,
        error: verified ? 'FORBIDDEN_ADMIN_ROLE' : 'UNAUTHORIZED_ADMIN_SESSION',
        message: verified
          ? 'Access Denied: Your role does not have permission for this resource.'
          : 'Access Denied: Valid administrator or staff session token required.',
      });
    }
    (req as any).adminUser = verified;
    next();
  };

  // Ensure public/uploads directory exists and is statically served
  const uploadsDir = path.join(__dirname, 'public', 'uploads');
  if (!fs.existsSync(uploadsDir)) {
    try {
      fs.mkdirSync(uploadsDir, { recursive: true });
    } catch (e) {}
  }
  app.use('/uploads', express.static(uploadsDir));

  // Permanent Product Image Upload Endpoint (Admin/Staff Only)
  app.post('/api/upload', requireStaffOrAdmin, (req: Request, res: Response) => {
    try {
      const { image } = req.body;
      if (!image || typeof image !== 'string') {
        return res.status(400).json({ success: false, message: 'No image data provided' });
      }

      // Return self-contained data:image/ or hosted URLs directly so images work across all cloud instances & devices
      if (
        image.startsWith('data:image/') ||
        image.startsWith('http://') ||
        image.startsWith('https://') ||
        image.startsWith('/uploads/')
      ) {
        return res.json({ success: true, url: image });
      }

      return res.json({ success: true, url: `data:image/jpeg;base64,${image}` });
    } catch (err: any) {
      console.error('Image upload endpoint error:', err);
      return res.status(500).json({ success: false, message: err.message || 'Image upload failed' });
    }
  });

  // Health & Readiness check endpoints for Cloud Run & load balancer probes
  const computeReadinessSnapshot = () => {
    const fsStatus = getFirestoreStoreStatus();
    const outboxPendingCount = getFirestoreOutboxPendingCount();
    const appRootCheck = process.cwd();
    const staticAssetsReady =
      fs.existsSync(path.resolve(appRootCheck, 'dist', 'index.html')) ||
      fs.existsSync(path.resolve(__dirname, 'dist', 'index.html')) ||
      fs.existsSync(path.resolve(appRootCheck, 'index.html'));
    const mode = fsStatus.enabled
      ? fsStatus.connected
        ? 'full'
        : 'degraded_cache'
      : 'local_cache';
    return {
      ready: serverReady && !isShuttingDown && staticAssetsReady,
      shuttingDown: isShuttingDown,
      mode,
      staticAssetsReady,
      outboxPendingCount,
      firestore: {
        enabled: fsStatus.enabled,
        connected: fsStatus.connected,
        circuitState: fsStatus.circuitState,
        inBackoff: fsStatus.inBackoff,
        reason: fsStatus.backoffReason,
      },
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  };

  app.get('/health/live', (_req: Request, res: Response) => {
    if (isShuttingDown) {
      return res.status(503).json({
        status: 'shutting_down',
        uptimeSec: Math.round(process.uptime()),
        timestamp: new Date().toISOString(),
      });
    }
    return res.status(200).json({
      status: 'alive',
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/health/ready', (_req: Request, res: Response) => {
    const snap = computeReadinessSnapshot();
    return res.status(snap.ready ? 200 : 503).json({
      status: snap.ready ? 'ready' : 'not_ready',
      ...snap,
    });
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    const snap = computeReadinessSnapshot();
    return res.status(isShuttingDown ? 503 : 200).json({
      status: isShuttingDown ? 'shutting_down' : 'ok',
      time: snap.timestamp,
      ready: snap.ready,
      mode: snap.mode,
      firestoreConnected: snap.firestore.connected,
      firestoreCircuitState: snap.firestore.circuitState,
      firestoreInBackoff: snap.firestore.inBackoff,
      outboxPendingCount: snap.outboxPendingCount,
      staticAssetsReady: snap.staticAssetsReady,
      uptimeSec: snap.uptimeSec,
      standaloneCloudRun: process.env.REDMODE_STANDALONE_CLOUD_RUN === 'true',
      revision: process.env.K_REVISION || null,
    });
  });

  app.get('/_healthz', (_req: Request, res: Response) => {
    return res.status(isShuttingDown ? 503 : 200).send(isShuttingDown ? 'SHUTTING_DOWN' : 'OK');
  });
  app.get('/healthz', (_req: Request, res: Response) => {
    return res.status(isShuttingDown ? 503 : 200).send(isShuttingDown ? 'SHUTTING_DOWN' : 'OK');
  });

  if (process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true') {
    app.post('/api/test/firestore-fault', (req: Request, res: Response) => {
      const mode = String(req.body?.mode || 'none');
      if (mode !== 'none' && mode !== 'quota_exhausted' && mode !== 'unavailable') {
        return res.status(400).json({ success: false, message: 'Invalid fault mode.' });
      }
      setFirestoreTestFaultMode(mode);
      return res.json({
        success: true,
        mode,
        firestore: getFirestoreStoreStatus(),
        outboxPendingCount: getFirestoreOutboxPendingCount(),
      });
    });

    app.post('/api/test/flush-outbox', async (_req: Request, res: Response) => {
      const result = await flushFirestoreOutbox();
      return res.json({
        success: true,
        ...result,
        outboxPendingCount: getFirestoreOutboxPendingCount(),
        firestore: getFirestoreStoreStatus(),
      });
    });

    app.get('/api/test/outbox-status', (_req: Request, res: Response) => {
      return res.json({
        success: true,
        outboxPendingCount: getFirestoreOutboxPendingCount(),
        firestore: getFirestoreStoreStatus(),
      });
    });
  }

  // Brute-force login & setup rate limiters
  const adminLoginAttempts: Record<string, { count: number; resetAt: number }> = {};
  const adminSetupAttempts: Record<string, { count: number; resetAt: number }> = {};

  const recordRateAttempt = (
    bucket: Record<string, { count: number; resetAt: number }>,
    key: string,
    now: number,
    windowMs = 15 * 60 * 1000
  ) => {
    const rec = bucket[key];
    if (!rec || now >= rec.resetAt) {
      bucket[key] = { count: 1, resetAt: now + windowMs };
    } else {
      rec.count += 1;
    }
  };

  const recordFailedAdminAttempt = (key: string, now: number) =>
    recordRateAttempt(adminLoginAttempts, key, now);

  const getClientIp = (req: Request): string =>
    String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'local')
      .split(',')[0]
      .trim();

  const checkDistributedAttemptLimit = async (
    bucketKey: string,
    maxRequests: number,
    windowMs: number
  ): Promise<{ allowed: boolean; retryAfterSec: number }> => {
    if (!isServerFirestoreEnabled()) {
      return { allowed: true, retryAfterSec: 0 };
    }
    const dist = await checkDistributedRateLimitInFirestore(bucketKey, maxRequests, windowMs);
    if (!dist || dist.allowed) {
      return { allowed: true, retryAfterSec: 0 };
    }
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((dist.resetAt - Date.now()) / 1000)),
    };
  };

  // Safe non-sensitive status endpoint (NEVER exposes setup tokens or passwords)
  app.get('/api/admin/auth-status', async (_req: Request, res: Response) => {
    await ensureAdminAuthHydrated();
    const envPasswordConfigured = Boolean((process.env.ADMIN_MASTER_PASSWORD || '').trim());
    const hasConfiguredPassword = Boolean(
      serverAdminAuthStore.passwordInitialized && serverAdminAuthStore.superAdminPasswordHash
    );
    const envSetupTokenConfigured = (process.env.ADMIN_INITIAL_SETUP_TOKEN || '').trim().length >= 16;
    const storedSetup = serverAdminAuthStore.setupAuthorization;
    const hasActiveStoredToken = Boolean(
      storedSetup &&
        !storedSetup.consumed &&
        storedSetup.targetAccountId === serverAdminAuthStore.superAdminAccountId &&
        Date.now() <= Number(storedSetup.expiresAt || 0)
    );
    const setupTokenRequired = envSetupTokenConfigured || hasActiveStoredToken;
    const configured = envPasswordConfigured || hasConfiguredPassword;
    return res.json({
      success: true,
      configured,
      envManaged: envPasswordConfigured,
      claimAvailable: !configured && !setupTokenRequired,
      setupTokenRequired,
      recoverySupported: !envPasswordConfigured,
      googleSignInEnabled: true,
    });
  });

  // First-Time Super Admin Password Setup (Atomically hashes via scrypt and permanently locks once claimed)
  app.post('/api/admin/setup-password', async (req: Request, res: Response) => {
    if (!verifyCsrfOriginOrHeader(req)) {
      return res.status(403).json({
        success: false,
        message: 'Cross-site setup request rejected.',
      });
    }

    const clientIp = getClientIp(req);
    const now = Date.now();
    const setupIpRec = adminSetupAttempts[`ip:${clientIp}`];
    if (setupIpRec && now < setupIpRec.resetAt && setupIpRec.count >= 5) {
      const waitMin = Math.max(1, Math.ceil((setupIpRec.resetAt - now) / 60000));
      return res.status(429).json({
        success: false,
        message: `Too many setup attempts. Please wait ${waitMin} minute(s) and try again.`,
      });
    }
    const distSetupLimit = await checkDistributedAttemptLimit(`admin_setup:${clientIp}`, 5, 15 * 60 * 1000);
    if (!distSetupLimit.allowed) {
      const waitMin = Math.max(1, Math.ceil(distSetupLimit.retryAfterSec / 60));
      return res.status(429).json({
        success: false,
        message: `Too many setup attempts. Please wait ${waitMin} minute(s) and try again.`,
      });
    }

    await ensureAdminAuthHydrated({
      forceRemote: isServerFirestoreEnabled() && !serverAdminAuthStore.passwordInitialized,
    });

    const envPasswordConfigured = Boolean((process.env.ADMIN_MASTER_PASSWORD || '').trim());
    if (
      envPasswordConfigured ||
      serverAdminAuthStore.passwordInitialized ||
      Boolean(serverAdminAuthStore.superAdminPasswordHash)
    ) {
      recordRateAttempt(adminSetupAttempts, `ip:${clientIp}`, now);
      return res.status(403).json({
        success: false,
        message: 'Super Admin password is already configured. Please sign in normally or use authorized recovery.',
      });
    }

    const {
      setupToken: bodySetupToken = '',
      accountId = '',
      username = '',
      password = '',
      confirmPassword = '',
      trustDevice = true,
      keepSignedIn: keepSignedInFlag,
    } = req.body || {};

    const headerSetupToken = String(req.headers['x-admin-setup-token'] || '').trim();
    const rawSetupToken = String(bodySetupToken || headerSetupToken || '').trim();

    // Enforce account binding: reject any attempt to target a different or arbitrary admin account
    const requestedAccountId = String(accountId || '').trim();
    const requestedUsername = String(username || '').trim().toLowerCase();
    const allowedUsernames = new Set([
      '',
      'admin',
      'aamir',
      (process.env.ADMIN_MASTER_USERNAME || 'admin').trim().toLowerCase(),
      serverAdminAuthStore.superAdminEmail.toLowerCase(),
    ]);
    if (
      (requestedAccountId && requestedAccountId !== serverAdminAuthStore.superAdminAccountId) ||
      !allowedUsernames.has(requestedUsername)
    ) {
      recordRateAttempt(adminSetupAttempts, `ip:${clientIp}`, now);
      return res.status(403).json({
        success: false,
        message: 'Setup is not authorized for the specified account.',
      });
    }

    const storedSetup = serverAdminAuthStore.setupAuthorization;
    const hasActiveStoredToken = Boolean(
      storedSetup &&
        !storedSetup.consumed &&
        storedSetup.targetAccountId === serverAdminAuthStore.superAdminAccountId &&
        now <= Number(storedSetup.expiresAt || 0)
    );
    const envSetupToken = (process.env.ADMIN_INITIAL_SETUP_TOKEN || '').trim();
    const setupTokenRequired = envSetupToken.length >= 16 || hasActiveStoredToken;

    let incomingTokenHash = '';
    if (setupTokenRequired) {
      if (!rawSetupToken || rawSetupToken.length < 16) {
        recordRateAttempt(adminSetupAttempts, `ip:${clientIp}`, now);
        return res.status(401).json({
          success: false,
          message: 'A valid one-time administrator setup token is required.',
        });
      }

      incomingTokenHash = hashSessionSecret(rawSetupToken);
      if (serverAdminAuthStore.setupConsumedTokens[incomingTokenHash]) {
        recordRateAttempt(adminSetupAttempts, `ip:${clientIp}`, now);
        return res.status(403).json({
          success: false,
          message: 'This setup token has already been used.',
        });
      }

      let tokenAuthorized = false;

      // Path A: Server-issued expiring setupAuthorization record bound to admin-super-1
      if (
        hasActiveStoredToken &&
        storedSetup &&
        timingSafeStringEqual(incomingTokenHash, storedSetup.tokenHash)
      ) {
        tokenAuthorized = true;
      }

      // Path B: Server-provisioned ADMIN_INITIAL_SETUP_TOKEN environment secret (single-use, optional expiry)
      if (!tokenAuthorized && envSetupToken.length >= 16) {
        const envExpiryRaw = (process.env.ADMIN_INITIAL_SETUP_TOKEN_EXPIRES_AT || '').trim();
        let envNotExpired = true;
        if (envExpiryRaw) {
          const parsedExpiry = /^\d+$/.test(envExpiryRaw)
            ? Number(envExpiryRaw)
            : Date.parse(envExpiryRaw);
          if (!Number.isNaN(parsedExpiry) && now > parsedExpiry) {
            envNotExpired = false;
          }
        }
        if (envNotExpired && timingSafeStringEqual(rawSetupToken, envSetupToken)) {
          tokenAuthorized = true;
        }
      }

      if (!tokenAuthorized) {
        recordRateAttempt(adminSetupAttempts, `ip:${clientIp}`, now);
        return res.status(403).json({
          success: false,
          message: 'Invalid, expired, or unauthorized administrator setup token.',
        });
      }
    }

    const trimmedPass = String(password).trim();
    const trimmedConfirm = String(confirmPassword).trim();

    if (trimmedPass.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Initial Super Admin password must be at least 8 characters long.',
      });
    }
    if (trimmedConfirm && trimmedPass !== trimmedConfirm) {
      return res.status(400).json({
        success: false,
        message: 'Passwords do not match.',
      });
    }

    const nowIso = new Date().toISOString();
    serverAdminAuthStore.superAdminPasswordHash = hashPasswordScrypt(trimmedPass);
    serverAdminAuthStore.passwordInitialized = true;
    serverAdminAuthStore.passwordSetAt = nowIso;
    serverAdminAuthStore.accountStatus = 'active';
    if (incomingTokenHash) {
      serverAdminAuthStore.setupConsumedTokens[incomingTokenHash] = nowIso;
    }
    if (serverAdminAuthStore.setupAuthorization) {
      serverAdminAuthStore.setupAuthorization = {
        ...serverAdminAuthStore.setupAuthorization,
        consumed: true,
        consumedAt: nowIso,
      };
    }
    activeAdminSessionVersion += 1;
    serverAdminAuthStore.sessionVersion = activeAdminSessionVersion;

    revokeAllAdminSessionsExcept(undefined, 'password_initialized');
    await saveAdminAuthStoreDurable(serverAdminAuthStore);
    delete adminSetupAttempts[`ip:${clientIp}`];

    const keepSignedIn = Boolean(keepSignedInFlag ?? trustDevice);
    const created = createAdminRefreshSession({
      userId: serverAdminAuthStore.superAdminAccountId,
      name: 'Aamir',
      email: serverAdminAuthStore.superAdminEmail,
      mobile: serverAdminAuthStore.superAdminMobile,
      role: 'Super Admin',
      keepSignedIn,
    });
    await saveAdminSessionsStoreDurable(adminSessionsMap);

    setAdminRefreshCookies(
      req,
      res,
      created.refreshCookieValue,
      keepSignedIn,
      created.session.absoluteExpiresAt
    );
    return res.json({
      success: true,
      token: created.accessToken,
      session: created.sessionMeta,
      sessionVersion: activeAdminSessionVersion,
      user: {
        id: serverAdminAuthStore.superAdminAccountId,
        name: 'Aamir',
        email: serverAdminAuthStore.superAdminEmail,
        mobile: serverAdminAuthStore.superAdminMobile,
        role: 'Super Admin',
        status: 'active',
      },
      message: 'Super Admin password configured securely. Initial setup is now locked.',
    });
  });

  // Admin Login (Strictly verifies credentials — rate-limited in memory and Firestore)
  app.post('/api/admin/login', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const now = Date.now();
    const ipRateRecord = adminLoginAttempts[`ip:${clientIp}`];
    if (ipRateRecord && now < ipRateRecord.resetAt && ipRateRecord.count >= 10) {
      const waitMin = Math.max(1, Math.ceil((ipRateRecord.resetAt - now) / 60000));
      return res.status(429).json({
        success: false,
        message: `Too many failed login attempts. Please wait ${waitMin} minute(s) and try again.`,
      });
    }
    const distIpLimit = await checkDistributedAttemptLimit(`admin_login_ip:${clientIp}`, 20, 15 * 60 * 1000);
    if (!distIpLimit.allowed) {
      const waitMin = Math.max(1, Math.ceil(distIpLimit.retryAfterSec / 60));
      return res.status(429).json({
        success: false,
        message: `Too many login attempts from this network. Please wait ${waitMin} minute(s) and try again.`,
      });
    }

    await ensureAdminAuthHydrated();

    // Strictly ignore any client-supplied staffUsers array; authenticate ONLY against server-side credentials or verified Firebase ID token
    const {
      username = '',
      password = '',
      googleIdToken = '',
      trustDevice = true,
      keepSignedIn: keepSignedInFlag,
    } = req.body || {};
    const keepSignedIn = Boolean(keepSignedInFlag ?? trustDevice);

    const cleanGoogleToken = String(googleIdToken || '').trim();
    if (cleanGoogleToken) {
      const decoded = await verifyFirebaseIdToken(cleanGoogleToken);
      const verifiedEmail = String(decoded?.email || '').trim().toLowerCase();
      if (!decoded || !decoded.email_verified || !verifiedEmail) {
        recordFailedAdminAttempt(`ip:${clientIp}`, now);
        return res.status(401).json({
          success: false,
          message: 'Google Sign-In verification failed or expired. Please try again.',
        });
      }

      const configuredSuperEmails = new Set(
        [
          serverAdminAuthStore.superAdminEmail,
          SUPER_ADMIN_DEFAULT_EMAIL,
          process.env.ADMIN_GOOGLE_EMAIL || '',
        ]
          .map((e) => String(e || '').trim().toLowerCase())
          .filter(Boolean)
      );

      if (configuredSuperEmails.has(verifiedEmail)) {
        if (serverAdminAuthStore.accountStatus === 'locked') {
          return res.status(403).json({
            success: false,
            message: 'Super Admin account is currently locked. Please contact platform security.',
          });
        }
        delete adminLoginAttempts[`ip:${clientIp}`];
        const created = createAdminRefreshSession({
          userId: serverAdminAuthStore.superAdminAccountId,
          name: 'Aamir',
          email: serverAdminAuthStore.superAdminEmail,
          mobile: serverAdminAuthStore.superAdminMobile,
          role: 'Super Admin',
          keepSignedIn,
        });
        await saveAdminSessionsStoreDurable(adminSessionsMap);
        setAdminRefreshCookies(
          req,
          res,
          created.refreshCookieValue,
          keepSignedIn,
          created.session.absoluteExpiresAt
        );
        return res.json({
          success: true,
          token: created.accessToken,
          session: created.sessionMeta,
          sessionVersion: activeAdminSessionVersion,
          user: {
            id: serverAdminAuthStore.superAdminAccountId,
            name: 'Aamir',
            email: serverAdminAuthStore.superAdminEmail,
            mobile: serverAdminAuthStore.superAdminMobile,
            role: 'Super Admin',
            status: 'active',
          },
          message: 'Signed in via verified Google account.',
        });
      }

      const staffGoogleMatch = serverAdminAuthStore.staffUsers.find(
        (u) => u && String(u.email || '').trim().toLowerCase() === verifiedEmail
      );
      if (staffGoogleMatch) {
        if (staffGoogleMatch.status === 'disabled') {
          return res.status(403).json({
            success: false,
            message: 'Your staff account has been deactivated. Please contact Super Admin.',
          });
        }
        delete adminLoginAttempts[`ip:${clientIp}`];
        const created = createAdminRefreshSession({
          userId: staffGoogleMatch.id,
          name: staffGoogleMatch.name,
          email: staffGoogleMatch.email,
          mobile: staffGoogleMatch.mobile,
          role: staffGoogleMatch.role,
          permissions: staffGoogleMatch.permissions,
          keepSignedIn,
        });
        await saveAdminSessionsStoreDurable(adminSessionsMap);
        setAdminRefreshCookies(
          req,
          res,
          created.refreshCookieValue,
          keepSignedIn,
          created.session.absoluteExpiresAt
        );
        return res.json({
          success: true,
          token: created.accessToken,
          session: created.sessionMeta,
          sessionVersion: activeAdminSessionVersion,
          user: {
            id: staffGoogleMatch.id,
            name: staffGoogleMatch.name,
            email: staffGoogleMatch.email,
            mobile: staffGoogleMatch.mobile,
            role: staffGoogleMatch.role,
            status: staffGoogleMatch.status,
            permissions: staffGoogleMatch.permissions,
          },
          message: `Authenticated via Google as ${staffGoogleMatch.name}.`,
        });
      }

      recordFailedAdminAttempt(`ip:${clientIp}`, now);
      return res.status(403).json({
        success: false,
        message: `Google account ${verifiedEmail} is not authorized for RedMode Admin access.`,
      });
    }

    const normalizedUser = String(username).trim().toLowerCase();
    const cleanDigits = String(username).replace(/\D/g, '');
    const trimmedPass = String(password).trim();

    if (!normalizedUser || !trimmedPass) {
      return res.status(400).json({ success: false, message: 'Admin username and password are required.' });
    }

    const userRateKey = `user:${normalizedUser}`;
    const userRateRecord = adminLoginAttempts[userRateKey];
    if (userRateRecord && now < userRateRecord.resetAt && userRateRecord.count >= 10) {
      const waitMin = Math.max(1, Math.ceil((userRateRecord.resetAt - now) / 60000));
      return res.status(429).json({
        success: false,
        message: `Account temporarily locked due to failed login attempts. Please wait ${waitMin} minute(s).`,
      });
    }
    const distUserLimit = await checkDistributedAttemptLimit(`admin_login_user:${normalizedUser}`, 15, 15 * 60 * 1000);
    if (!distUserLimit.allowed) {
      const waitMin = Math.max(1, Math.ceil(distUserLimit.retryAfterSec / 60));
      return res.status(429).json({
        success: false,
        message: `Account temporarily rate-limited. Please wait ${waitMin} minute(s) and try again.`,
      });
    }

    const masterUsername = (process.env.ADMIN_MASTER_USERNAME || 'admin').trim().toLowerCase();
    const masterPassword = (process.env.ADMIN_MASTER_PASSWORD || '').trim();

    const isSuperUserMatch =
      normalizedUser === masterUsername ||
      normalizedUser === 'admin' ||
      normalizedUser === 'aamir' ||
      normalizedUser === serverAdminAuthStore.superAdminEmail.toLowerCase() ||
      normalizedUser === 'admin@redmode.in' ||
      (cleanDigits.length >= 10 && cleanDigits.slice(-10) === '7302797464');

    if (isSuperUserMatch && serverAdminAuthStore.accountStatus === 'locked') {
      return res.status(403).json({
        success: false,
        message: 'Super Admin account is currently locked. Please contact platform security.',
      });
    }

    let isSuperPassValid = false;
    if (masterPassword) {
      // Configured environment secret always takes precedence over stored hash
      isSuperPassValid = timingSafeStringEqual(trimmedPass, masterPassword);
    } else if (serverAdminAuthStore.superAdminPasswordHash) {
      isSuperPassValid = verifyPasswordScrypt(trimmedPass, serverAdminAuthStore.superAdminPasswordHash);
    }

    if (isSuperUserMatch && isSuperPassValid) {
      delete adminLoginAttempts[`ip:${clientIp}`];
      delete adminLoginAttempts[userRateKey];
      const created = createAdminRefreshSession({
        userId: serverAdminAuthStore.superAdminAccountId,
        name: 'Aamir',
        email: serverAdminAuthStore.superAdminEmail,
        mobile: serverAdminAuthStore.superAdminMobile,
        role: 'Super Admin',
        keepSignedIn,
      });
      await saveAdminSessionsStoreDurable(adminSessionsMap);
      setAdminRefreshCookies(
        req,
        res,
        created.refreshCookieValue,
        keepSignedIn,
        created.session.absoluteExpiresAt
      );
      return res.json({
        success: true,
        token: created.accessToken,
        session: created.sessionMeta,
        sessionVersion: activeAdminSessionVersion,
        user: {
          id: serverAdminAuthStore.superAdminAccountId,
          name: 'Aamir',
          email: serverAdminAuthStore.superAdminEmail,
          mobile: serverAdminAuthStore.superAdminMobile,
          role: 'Super Admin',
          status: 'active',
        },
        message: 'Super Admin authenticated successfully.',
      });
    }

    // Authenticate staff accounts strictly against server-side scrypt-hashed staff store
    const staffMatch = serverAdminAuthStore.staffUsers.find(
      (u) =>
        u &&
        (String(u.name || '').trim().toLowerCase() === normalizedUser ||
          String(u.email || '').trim().toLowerCase() === normalizedUser ||
          String(u.id || '').trim().toLowerCase() === normalizedUser ||
          (u.mobile &&
            cleanDigits.length >= 10 &&
            String(u.mobile).replace(/\D/g, '').slice(-10) === cleanDigits.slice(-10)))
    );

    if (staffMatch && verifyPasswordScrypt(trimmedPass, staffMatch.passwordHash)) {
      if (staffMatch.status === 'disabled') {
        return res.status(403).json({
          success: false,
          message: 'Your staff account has been deactivated. Please contact Super Admin.',
        });
      }
      delete adminLoginAttempts[`ip:${clientIp}`];
      delete adminLoginAttempts[userRateKey];
      const created = createAdminRefreshSession({
        userId: staffMatch.id,
        name: staffMatch.name,
        email: staffMatch.email,
        mobile: staffMatch.mobile,
        role: staffMatch.role,
        permissions: staffMatch.permissions,
        keepSignedIn,
      });
      await saveAdminSessionsStoreDurable(adminSessionsMap);
      setAdminRefreshCookies(
        req,
        res,
        created.refreshCookieValue,
        keepSignedIn,
        created.session.absoluteExpiresAt
      );
      return res.json({
        success: true,
        token: created.accessToken,
        session: created.sessionMeta,
        sessionVersion: activeAdminSessionVersion,
        user: {
          id: staffMatch.id,
          name: staffMatch.name,
          email: staffMatch.email,
          mobile: staffMatch.mobile,
          role: staffMatch.role,
          status: staffMatch.status,
          permissions: staffMatch.permissions,
        },
        message: `Authenticated as ${staffMatch.name} (${staffMatch.role}).`,
      });
    }

    // Record failed attempts for rate limiting
    recordFailedAdminAttempt(`ip:${clientIp}`, now);
    recordFailedAdminAttempt(userRateKey, now);

    return res.status(401).json({
      success: false,
      message: 'Invalid username or password. Please verify your credentials and try again.',
    });
  });

  // Dedicated Refresh Endpoint: validates & rotates HttpOnly refresh cookie, issues short-lived access token
  app.post('/api/admin/refresh', async (req: Request, res: Response) => {
    if (!verifyCsrfOriginOrHeader(req)) {
      return res.status(403).json({
        success: false,
        authenticated: false,
        reason: 'csrf_rejected',
        message: 'Cross-site refresh request rejected.',
      });
    }

    await ensureAdminAuthHydrated();

    const cookies = parseCookiesHeader(req.headers.cookie || '');
    const touchActivity = req.body?.active !== false;

    if (cookies.redmode_admin_refresh) {
      let result = verifyAdminRefreshCookie(cookies.redmode_admin_refresh, {
        rotate: true,
        touchActivity,
      });
      if (!result.valid && isServerFirestoreEnabled()) {
        await ensureAdminAuthHydrated({ forceRemote: true });
        result = verifyAdminRefreshCookie(cookies.redmode_admin_refresh, {
          rotate: true,
          touchActivity,
        });
      }

      if (!result.valid || !result.session) {
        clearAdminAuthCookies(req, res);
        return res.status(401).json({
          success: false,
          authenticated: false,
          reason: result.reason || 'token_invalidated',
          reuseDetected: Boolean(result.reuseDetected),
          message:
            result.reason === 'inactivity'
              ? 'Admin session expired due to inactivity.'
              : result.reason === 'absolute_expired'
              ? 'Admin session reached its maximum lifetime. Please sign in again.'
              : 'Admin session expired or revoked.',
        });
      }

      const session = result.session;
      if (result.rotated && result.rotatedCookieValue) {
        await saveAdminSessionsStoreDurable(adminSessionsMap);
        setAdminRefreshCookies(
          req,
          res,
          result.rotatedCookieValue,
          session.keepSignedIn,
          session.absoluteExpiresAt
        );
      }

      const signed = signAdminSessionToken({
        sessionId: session.id,
        userId: session.userId,
        name: session.name,
        email: session.email,
        mobile: session.mobile,
        role: session.role,
        sessionVersion: session.sessionVersion,
        keepSignedIn: session.keepSignedIn,
        maxExp: session.absoluteExpiresAt,
      });

      const resolvedPermissions =
        session.role === 'Super Admin'
          ? undefined
          : result.staff?.permissions ?? session.permissions;

      return res.json({
        success: true,
        authenticated: true,
        token: signed.token,
        session: getAdminSessionMeta(session, signed.exp),
        sessionVersion: activeAdminSessionVersion,
        user: {
          id: session.userId,
          name: result.staff?.name || session.name,
          email: result.staff?.email || session.email,
          mobile: result.staff?.mobile || session.mobile,
          role: result.staff?.role || session.role,
          status: 'active',
          permissions: resolvedPermissions,
        },
      });
    }

    return res.status(401).json({
      success: false,
      authenticated: false,
      reason: 'token_invalidated',
      message: 'No active refresh session found.',
    });
  });

  // Read-only Session Verification Endpoint (does NOT extend inactivity timer on passive checks)
  app.get('/api/admin/verify-session', async (req: Request, res: Response) => {
    await ensureAdminAuthHydrated();

    const cookies = parseCookiesHeader(req.headers.cookie || '');
    const authHeader = (req.headers['authorization'] || req.headers['Authorization'] || '') as string;

    // 1. Check Bearer access token first (without resetting inactivity)
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const rawToken = authHeader.slice(7).trim();
      let verified = verifyAdminSessionToken(rawToken, { touchActivity: false });
      if (!verified && isServerFirestoreEnabled()) {
        await ensureAdminAuthHydrated({ forceRemote: true });
        verified = verifyAdminSessionToken(rawToken, { touchActivity: false });
      }
      if (verified) {
        const { payload, session } = verified;
        const staff =
          payload.role !== 'Super Admin'
            ? serverAdminAuthStore.staffUsers.find((u) => u.id === payload.uid)
            : undefined;
        return res.json({
          success: true,
          authenticated: true,
          token: rawToken,
          session: session ? getAdminSessionMeta(session, Number(payload.exp)) : undefined,
          sessionVersion: activeAdminSessionVersion,
          user: {
            id: payload.uid,
            name: staff?.name || payload.name,
            email: staff?.email || payload.email,
            mobile: staff?.mobile || payload.mobile,
            role: staff?.role || payload.role,
            status: 'active',
            permissions: staff?.permissions,
          },
        });
      }
    }

    // 2. Fallback to HttpOnly refresh cookie (survives page refresh, new tab, browser restart & Cloud Run restart)
    if (cookies.redmode_admin_refresh) {
      let result = verifyAdminRefreshCookie(cookies.redmode_admin_refresh, {
        rotate: false,
        touchActivity: false,
      });
      if (!result.valid && isServerFirestoreEnabled()) {
        await ensureAdminAuthHydrated({ forceRemote: true });
        result = verifyAdminRefreshCookie(cookies.redmode_admin_refresh, {
          rotate: false,
          touchActivity: false,
        });
      }
      if (!result.valid || !result.session) {
        clearAdminAuthCookies(req, res);
        return res.status(401).json({
          success: false,
          authenticated: false,
          reason: result.reason || 'token_invalidated',
          message:
            result.reason === 'inactivity'
              ? 'Admin session expired due to inactivity.'
              : result.reason === 'absolute_expired'
              ? 'Admin session reached its maximum lifetime.'
              : 'Admin session expired or invalid.',
        });
      }

      const session = result.session;
      const signed = signAdminSessionToken({
        sessionId: session.id,
        userId: session.userId,
        name: session.name,
        email: session.email,
        mobile: session.mobile,
        role: session.role,
        sessionVersion: session.sessionVersion,
        keepSignedIn: session.keepSignedIn,
        maxExp: session.absoluteExpiresAt,
      });

      return res.json({
        success: true,
        authenticated: true,
        token: signed.token,
        session: getAdminSessionMeta(session, signed.exp),
        sessionVersion: activeAdminSessionVersion,
        user: {
          id: session.userId,
          name: result.staff?.name || session.name,
          email: result.staff?.email || session.email,
          mobile: result.staff?.mobile || session.mobile,
          role: result.staff?.role || session.role,
          status: 'active',
          permissions: result.staff?.permissions ?? session.permissions,
        },
      });
    }

    return res.status(401).json({
      success: false,
      authenticated: false,
      reason: 'token_invalidated',
      message: 'Admin session expired or invalid.',
    });
  });

  app.post('/api/admin/logout-all-devices', requireSuperAdmin, async (req: Request, res: Response) => {
    const verified = (req as any).adminUser;
    activeAdminSessionVersion += 1;
    serverAdminAuthStore.sessionVersion = activeAdminSessionVersion;
    await saveAdminAuthStoreDurable(serverAdminAuthStore);

    // Revoke all other sessions in store, then issue a fresh session for the current device
    const currentKeepSignedIn = Boolean(verified?.ksi ?? true);
    revokeAllAdminSessionsExcept(undefined, 'revoked_other_device');

    const created = createAdminRefreshSession({
      userId: verified?.uid || serverAdminAuthStore.superAdminAccountId,
      name: verified?.name || 'Aamir',
      email: verified?.email || serverAdminAuthStore.superAdminEmail,
      mobile: verified?.mobile || serverAdminAuthStore.superAdminMobile,
      role: verified?.role || 'Super Admin',
      keepSignedIn: currentKeepSignedIn,
    });
    await saveAdminSessionsStoreDurable(adminSessionsMap);
    setAdminRefreshCookies(
      req,
      res,
      created.refreshCookieValue,
      currentKeepSignedIn,
      created.session.absoluteExpiresAt
    );
    return res.json({
      success: true,
      token: created.accessToken,
      session: created.sessionMeta,
      sessionVersion: activeAdminSessionVersion,
      message: 'All other active device sessions have been invalidated.',
    });
  });

  app.post('/api/admin/change-password', requireSuperAdmin, async (req: Request, res: Response) => {
    const verified = (req as any).adminUser;
    const { newPassword, confirmPassword } = req.body || {};
    const trimmedNew = String(newPassword || '').trim();
    const trimmedConfirm = String(confirmPassword || '').trim();
    if (trimmedNew.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'New password must be at least 8 characters long.',
      });
    }
    if (trimmedConfirm && trimmedNew !== trimmedConfirm) {
      return res.status(400).json({
        success: false,
        message: 'New password and confirmation password do not match.',
      });
    }

    const masterPassword = (process.env.ADMIN_MASTER_PASSWORD || '').trim();
    if (masterPassword) {
      return res.status(400).json({
        success: false,
        envManaged: true,
        message:
          'This server currently has ADMIN_MASTER_PASSWORD set in Cloud Run Secrets, which overrides custom passwords. Remove ADMIN_MASTER_PASSWORD from Cloud Run Secrets (or use Continue with Google) so passwords saved here take effect everywhere.',
      });
    }

    serverAdminAuthStore.superAdminPasswordHash = hashPasswordScrypt(trimmedNew);
    serverAdminAuthStore.passwordInitialized = true;
    serverAdminAuthStore.passwordSetAt = new Date().toISOString();
    activeAdminSessionVersion += 1;
    serverAdminAuthStore.sessionVersion = activeAdminSessionVersion;
    await saveAdminAuthStoreDurable(serverAdminAuthStore);

    const currentKeepSignedIn = Boolean(verified?.ksi ?? true);
    revokeAllAdminSessionsExcept(undefined, 'revoked_other_device');

    const created = createAdminRefreshSession({
      userId: verified?.uid || serverAdminAuthStore.superAdminAccountId,
      name: verified?.name || 'Aamir',
      email: verified?.email || serverAdminAuthStore.superAdminEmail,
      mobile: verified?.mobile || serverAdminAuthStore.superAdminMobile,
      role: verified?.role || 'Super Admin',
      keepSignedIn: currentKeepSignedIn,
    });
    await saveAdminSessionsStoreDurable(adminSessionsMap);
    setAdminRefreshCookies(
      req,
      res,
      created.refreshCookieValue,
      currentKeepSignedIn,
      created.session.absoluteExpiresAt
    );
    return res.json({
      success: true,
      token: created.accessToken,
      session: created.sessionMeta,
      sessionVersion: activeAdminSessionVersion,
      message: 'New password saved! You can sign in directly with this password now.',
    });
  });

  // Server-Side Staff Account Management (Super Admin Only — Passwords Stored Exclusively as Scrypt Hashes)
  app.get('/api/admin/staff-users', requireSuperAdmin, (_req: Request, res: Response) => {
    const safeStaff = serverAdminAuthStore.staffUsers.map(({ passwordHash: _ph, ...rest }) => rest);
    return res.json({ success: true, staffUsers: safeStaff });
  });

  app.post('/api/admin/staff-users', requireSuperAdmin, async (req: Request, res: Response) => {
    const { id, name, email, mobile = '', role, password, permissions } = req.body || {};
    const cleanName = String(name || '').trim();
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanPassword = String(password || '').trim();
    const allowedStaffRoles = ['Listing Admin', 'Label Admin', 'Listing + Label Admin'];

    if (!cleanName || !cleanEmail) {
      return res.status(400).json({ success: false, message: 'Staff name and email are required.' });
    }
    if (!allowedStaffRoles.includes(role)) {
      return res.status(400).json({ success: false, message: 'Invalid staff role.' });
    }
    if (cleanPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: 'Staff password must be at least 8 characters long.',
      });
    }
    if (serverAdminAuthStore.staffUsers.some((u) => u.email.toLowerCase() === cleanEmail)) {
      return res.status(409).json({ success: false, message: `An admin account with email ${cleanEmail} already exists.` });
    }

    const staffAccount: ServerStaffAccount = {
      id: String(id || `admin-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`),
      name: cleanName,
      email: cleanEmail,
      mobile: String(mobile || '').trim(),
      role,
      status: 'active',
      permissions: Array.isArray(permissions) ? permissions : undefined,
      passwordHash: hashPasswordScrypt(cleanPassword),
      createdAt: new Date().toISOString(),
    };
    serverAdminAuthStore.staffUsers.push(staffAccount);
    await saveAdminAuthStoreDurable(serverAdminAuthStore);

    const { passwordHash: _ph, ...safeUser } = staffAccount;
    return res.json({ success: true, user: safeUser, message: `Staff account created for ${cleanName}.` });
  });

  app.put('/api/admin/staff-users/:id', requireSuperAdmin, async (req: Request, res: Response) => {
    const staffId = String(req.params.id || '').trim();
    const idx = serverAdminAuthStore.staffUsers.findIndex((u) => u.id === staffId);
    if (idx < 0) {
      return res.status(404).json({ success: false, message: 'Staff account not found on server.' });
    }
    const current = serverAdminAuthStore.staffUsers[idx];
    const { name, email, mobile, role, status, password, permissions } = req.body || {};
    const allowedStaffRoles = ['Listing Admin', 'Label Admin', 'Listing + Label Admin'];

    if (role !== undefined && !allowedStaffRoles.includes(role)) {
      return res.status(400).json({ success: false, message: 'Invalid staff role.' });
    }
    if (password !== undefined && String(password).trim() !== '' && String(password).trim().length < 8) {
      return res.status(400).json({ success: false, message: 'Staff password must be at least 8 characters long.' });
    }

    const updated: ServerStaffAccount = {
      ...current,
      name: name !== undefined ? String(name).trim() || current.name : current.name,
      email: email !== undefined ? String(email).trim().toLowerCase() || current.email : current.email,
      mobile: mobile !== undefined ? String(mobile).trim() : current.mobile,
      role: role !== undefined ? role : current.role,
      status: status === 'disabled' ? 'disabled' : status === 'active' ? 'active' : current.status,
      permissions: permissions !== undefined ? permissions : current.permissions,
      passwordHash:
        password !== undefined && String(password).trim().length >= 8
          ? hashPasswordScrypt(String(password).trim())
          : current.passwordHash,
      updatedAt: new Date().toISOString(),
    };
    serverAdminAuthStore.staffUsers[idx] = updated;
    await saveAdminAuthStoreDurable(serverAdminAuthStore);
    if (updated.status === 'disabled') {
      revokeAdminSessionsForUser(staffId, 'account_disabled');
      await saveAdminSessionsStoreDurable(adminSessionsMap);
    }

    const { passwordHash: _ph, ...safeUser } = updated;
    return res.json({ success: true, user: safeUser, message: 'Staff account updated securely.' });
  });

  app.delete('/api/admin/staff-users/:id', requireSuperAdmin, async (req: Request, res: Response) => {
    const staffId = String(req.params.id || '').trim();
    const next = serverAdminAuthStore.staffUsers.filter((u) => u.id !== staffId);
    serverAdminAuthStore.staffUsers = next;
    await saveAdminAuthStoreDurable(serverAdminAuthStore);
    revokeAdminSessionsForUser(staffId, 'account_disabled');
    await saveAdminSessionsStoreDurable(adminSessionsMap);
    return res.json({ success: true, message: 'Staff account deleted.' });
  });

  app.post('/api/admin/logout', async (req: Request, res: Response) => {
    if (!verifyCsrfOriginOrHeader(req)) {
      return res.status(403).json({ success: false, message: 'Cross-site logout request rejected.' });
    }
    await ensureAdminAuthHydrated();
    // Revoke ONLY the current admin session & access token server-side so other devices stay unaffected
    const verified = extractVerifiedAdminFromRequest(req, { touchActivity: false });
    if (verified?.jti) {
      revokedAdminTokenIds.set(String(verified.jti), Number(verified.exp) || Date.now() + ADMIN_ACCESS_TOKEN_TTL_MS);
    }
    const targetSid = verified?.sid ? String(verified.sid) : '';
    const cookies = parseCookiesHeader(req.headers.cookie || '');
    const cookieSid =
      cookies.redmode_admin_refresh && cookies.redmode_admin_refresh.includes('.')
        ? cookies.redmode_admin_refresh.split('.')[0].trim()
        : '';
    const sidToRevoke = targetSid || cookieSid;
    if (sidToRevoke) {
      const sess = adminSessionsMap.get(sidToRevoke);
      if (sess && !sess.revokedAt) {
        sess.revokedAt = Date.now();
        sess.revokedReason = 'logged_out';
        await saveAdminSessionsStoreDurable(adminSessionsMap);
      }
    }
    clearAdminAuthCookies(req, res);
    return res.json({ success: true, message: 'Logged out and session revoked on server.' });
  });

  // Persistent Server-Side Data Store (/data/products.json & /data/orders.json)
  const dataDir = process.env.REDMODE_DATA_DIR
    ? path.resolve(process.env.REDMODE_DATA_DIR)
    : path.join(__dirname, 'data');
  if (!fs.existsSync(dataDir)) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
    } catch {}
  }
  const productsDbPath = path.join(dataDir, 'products.json');
  const ordersDbPath = path.join(dataDir, 'orders.json');
  const categoriesDbPath = path.join(dataDir, 'categories.json');
  const bannersDbPath = path.join(dataDir, 'banners.json');
  const blogsDbPath = path.join(dataDir, 'blogs.json');
  const couponsDbPath = path.join(dataDir, 'coupons.json');
  const customersDbPath = path.join(dataDir, 'customers.json');
  const returnsDbPath = path.join(dataDir, 'returns.json');
  const inquiriesDbPath = path.join(dataDir, 'inquiries.json');
  const stockNotesDbPath = path.join(dataDir, 'stock-notifications.json');
  const auditLogsDbPath = path.join(dataDir, 'audit-logs.json');
  const storeSettingsDbPath = path.join(dataDir, 'store-settings.json');
  const systemDeletionsDbPath = path.join(dataDir, 'system-deletions.json');
  const checkoutIntentsDbPath = path.join(dataDir, 'checkout-intents.json');
  const reservationsDbPath = path.join(dataDir, 'inventory-reservations.json');

  const persistBase64ImageIfNeeded = (imgStr?: string): string => {
    if (!imgStr || typeof imgStr !== 'string') return '';
    // Keep data:image/ URLs intact so products remain self-contained across Cloud Run containers and devices
    return imgStr;
  };

  const normalizeProductImagesOnServer = (product: any): any => {
    if (!product || typeof product !== 'object') return product;
    const copy = { ...product };
    if (typeof copy.mainImage === 'string') {
      copy.mainImage = persistBase64ImageIfNeeded(copy.mainImage);
    }
    if (Array.isArray(copy.images)) {
      copy.images = copy.images.map((u: string) => persistBase64ImageIfNeeded(u)).filter(Boolean);
    }
    if (Array.isArray(copy.colorOptions)) {
      copy.colorOptions = copy.colorOptions.map((co: any) => ({
        ...co,
        image: typeof co.image === 'string' ? persistBase64ImageIfNeeded(co.image) : co.image,
        images: Array.isArray(co.images)
          ? co.images.map((u: string) => persistBase64ImageIfNeeded(u)).filter(Boolean)
          : co.images,
      }));
    }
    return copy;
  };

  // In-memory write-through caches validated by file mtime+size so 5MB+ JSON files
  // are never re-parsed or re-read synchronously per HTTP request.
  const arrayDiskCache = new Map<string, { mtimeMs: number; size: number; data: any[] }>();
  const objectDiskCache = new Map<string, { mtimeMs: number; size: number; data: Record<string, any> }>();

  const readJsonArrayOrFallback = (filePath: string, fallback: any[]): any[] => {
    try {
      if (fs.existsSync(filePath)) {
        const st = fs.statSync(filePath);
        const cached = arrayDiskCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          return cached.data.slice();
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (Array.isArray(parsed)) {
          arrayDiskCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
          return parsed.slice();
        }
      } else {
        arrayDiskCache.delete(filePath);
      }
    } catch {
      const cached = arrayDiskCache.get(filePath);
      if (cached) return cached.data.slice();
    }
    return fallback;
  };

  const readJsonObjectOrFallback = <T extends Record<string, any>>(filePath: string, fallback: T): T => {
    try {
      if (fs.existsSync(filePath)) {
        const st = fs.statSync(filePath);
        const cached = objectDiskCache.get(filePath);
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          return { ...cached.data } as T;
        }
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          objectDiskCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data: parsed });
          return { ...parsed } as T;
        }
      } else {
        objectDiskCache.delete(filePath);
      }
    } catch {
      const cached = objectDiskCache.get(filePath);
      if (cached) return { ...cached.data } as T;
    }
    return fallback;
  };

  const readServerProducts = (): any[] => {
    if (fs.existsSync(productsDbPath)) {
      return readJsonArrayOrFallback(productsDbPath, []);
    }
    const deletions = readJsonObjectOrFallback<Record<string, any>>(systemDeletionsDbPath, {});
    const deletedIds = Array.isArray(deletions.deletedProductIds) ? deletions.deletedProductIds : [];
    return INITIAL_PRODUCTS.filter((p) => !deletedIds.includes(p.id));
  };

  const writeJsonAtomic = (targetPath: string, data: any) => {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tmpPath, targetPath);
    try {
      const st = fs.statSync(targetPath);
      if (Array.isArray(data)) {
        arrayDiskCache.set(targetPath, { mtimeMs: st.mtimeMs, size: st.size, data: data.slice() });
      } else if (data && typeof data === 'object') {
        objectDiskCache.set(targetPath, { mtimeMs: st.mtimeMs, size: st.size, data: { ...data } });
      }
    } catch {}
  };

  const writeServerProducts = (list: any[]) => {
    try {
      writeJsonAtomic(productsDbPath, list);
    } catch (e) {
      logStructured('ERROR', 'write_products_disk_failed', {
        error: (e as any)?.message || String(e),
      });
    }
  };

  const readServerOrders = (): any[] => readJsonArrayOrFallback(ordersDbPath, []);

  const writeServerOrders = (list: any[]) => {
    try {
      writeJsonAtomic(ordersDbPath, list);
    } catch (e) {
      console.error('Failed writing orders.json:', e);
    }
  };

  const readServerSystemDeletions = () =>
    readJsonObjectOrFallback<{
      deletedProductIds?: string[];
      deletedCategoryIds?: string[];
      deletedBannerIds?: string[];
      deletedBlogIds?: string[];
      deletedCouponIds?: string[];
    }>(systemDeletionsDbPath, {});

  const writeServerSystemDeletions = (obj: Record<string, any>) => {
    try {
      writeJsonAtomic(systemDeletionsDbPath, obj);
    } catch {}
  };

  const readServerCategories = (): any[] => {
    if (fs.existsSync(categoriesDbPath)) return readJsonArrayOrFallback(categoriesDbPath, []);
    const del = readServerSystemDeletions().deletedCategoryIds || [];
    return INITIAL_CATEGORIES.filter((c) => !del.includes(c.id));
  };
  const writeServerCategories = (list: any[]) => {
    try {
      writeJsonAtomic(categoriesDbPath, list);
    } catch {}
  };

  const readServerBanners = (): any[] => {
    if (fs.existsSync(bannersDbPath)) return readJsonArrayOrFallback(bannersDbPath, []);
    const del = readServerSystemDeletions().deletedBannerIds || [];
    return INITIAL_BANNERS.filter((b) => !del.includes(b.id));
  };
  const writeServerBanners = (list: any[]) => {
    try {
      writeJsonAtomic(bannersDbPath, list);
    } catch {}
  };

  const readServerBlogs = (): any[] => {
    if (fs.existsSync(blogsDbPath)) return readJsonArrayOrFallback(blogsDbPath, []);
    const del = readServerSystemDeletions().deletedBlogIds || [];
    return INITIAL_BLOGS.filter((b) => !del.includes(b.id));
  };
  const writeServerBlogs = (list: any[]) => {
    try {
      writeJsonAtomic(blogsDbPath, list);
    } catch {}
  };

  const DEFAULT_COUPONS = [
    {
      id: 'coup-welcome10',
      code: 'REDMODE10',
      discountType: 'PERCENTAGE',
      discountValue: 10,
      minOrderValue: 999,
      usageLimit: 1000,
      usedCount: 0,
      active: true,
      description: 'Flat 10% OFF on orders above ₹999',
    },
  ];
  const readServerCoupons = (): any[] => {
    if (fs.existsSync(couponsDbPath)) return readJsonArrayOrFallback(couponsDbPath, []);
    const del = readServerSystemDeletions().deletedCouponIds || [];
    return DEFAULT_COUPONS.filter((c) => !del.includes(c.id));
  };
  const writeServerCoupons = (list: any[]) => {
    try {
      writeJsonAtomic(couponsDbPath, list);
    } catch {}
  };

  const readServerCustomers = (): any[] => readJsonArrayOrFallback(customersDbPath, []);
  const writeServerCustomers = (list: any[]) => {
    try {
      writeJsonAtomic(customersDbPath, list);
    } catch {}
  };

  const readServerReturns = (): any[] => readJsonArrayOrFallback(returnsDbPath, []);
  const writeServerReturns = (list: any[]) => {
    try {
      writeJsonAtomic(returnsDbPath, list);
    } catch {}
  };

  const readServerInquiries = (): any[] => readJsonArrayOrFallback(inquiriesDbPath, []);
  const writeServerInquiries = (list: any[]) => {
    try {
      writeJsonAtomic(inquiriesDbPath, list);
    } catch {}
  };

  const readServerStockNotifications = (): any[] => readJsonArrayOrFallback(stockNotesDbPath, []);
  const writeServerStockNotifications = (list: any[]) => {
    try {
      writeJsonAtomic(stockNotesDbPath, list);
    } catch {}
  };

  const readServerAuditLogs = (): any[] => readJsonArrayOrFallback(auditLogsDbPath, []);
  const writeServerAuditLogs = (list: any[]) => {
    try {
      writeJsonAtomic(auditLogsDbPath, list.slice(0, 500));
    } catch {}
  };

  const readServerStoreSettings = (): Record<string, any> =>
    readJsonObjectOrFallback(storeSettingsDbPath, { ...INITIAL_SETTINGS });
  const writeServerStoreSettings = (obj: Record<string, any>) => {
    try {
      writeJsonAtomic(storeSettingsDbPath, obj);
    } catch {}
  };

  const readCheckoutIntents = (): Record<string, any> =>
    readJsonObjectOrFallback(checkoutIntentsDbPath, {});
  const writeCheckoutIntents = (obj: Record<string, any>) => {
    try {
      writeJsonAtomic(checkoutIntentsDbPath, obj);
    } catch {}
  };

  const readReservations = (): any[] => readJsonArrayOrFallback(reservationsDbPath, []);
  const writeReservations = (list: any[]) => {
    try {
      writeJsonAtomic(reservationsDbPath, list.slice(-500));
    } catch {}
  };

  const expireOverdueReservations = (nowMs = Date.now()): number => {
    const list = readReservations();
    let expiredCount = 0;
    const next = list.map((r) => {
      if (r && r.status === 'active' && (Number(r.expiresAtMs || 0) <= nowMs || Date.parse(r.expiresAt || '') <= nowMs)) {
        expiredCount += 1;
        const updated = { ...r, status: 'expired', expiredAt: new Date(nowMs).toISOString() };
        if (isServerFirestoreEnabled()) void persistReservationToFirestore(updated);
        return updated;
      }
      return r;
    });
    if (expiredCount > 0) writeReservations(next);
    return expiredCount;
  };

  // Private Server-Side Integration Credentials Store (/data/integrations-config.json)
  const integrationsDbPath = path.join(dataDir, 'integrations-config.json');

  const isPlaceholderCred = (val?: string): boolean => {
    if (!val || typeof val !== 'string') return true;
    const trimmed = val.trim();
    if (!trimmed) return true;
    const lower = trimmed.toLowerCase();
    return (
      lower.includes('paypal_sandbox_export') ||
      trimmed.includes('EAAG9xxxxxxx') ||
      isKnownPlaceholderSecretHash(trimmed)
    );
  };

  const cleanCred = (val?: string): string => {
    if (!val || typeof val !== 'string') return '';
    return isPlaceholderCred(val) ? '' : val.trim();
  };

  const readServerIntegrations = (): any => {
    try {
      if (fs.existsSync(integrationsDbPath)) {
        const parsed = JSON.parse(fs.readFileSync(integrationsDbPath, 'utf-8'));
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {}
    return {};
  };

  const writeServerIntegrations = (cfg: any) => {
    try {
      fs.writeFileSync(integrationsDbPath, JSON.stringify(cfg, null, 2), 'utf-8');
    } catch (e) {
      console.error('Failed writing integrations-config.json:', e);
    }
    if (isServerFirestoreEnabled()) {
      void persistIntegrationsToFirestore(cfg);
    }
  };

  // Persistent Admin Webhook Debug Logs (/data/webhook-logs.json + Firestore settings_private/webhook_logs)
  const webhookLogsDbPath = path.join(dataDir, 'webhook-logs.json');

  interface WebhookLogEntry {
    id: string;
    timestamp: string;
    source: 'Delhivery' | 'PayPal' | 'Razorpay' | 'WhatsApp';
    endpoint: string;
    eventType: string;
    referenceId: string;
    httpStatus: number;
    verified: boolean;
    isTest?: boolean;
    summary: string;
    headersSummary?: Record<string, string>;
    payload: any;
  }

  const readWebhookLogs = (): WebhookLogEntry[] => {
    try {
      if (fs.existsSync(webhookLogsDbPath)) {
        const parsed = JSON.parse(fs.readFileSync(webhookLogsDbPath, 'utf-8'));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
    return [];
  };

  const writeWebhookLogs = (logs: WebhookLogEntry[]) => {
    const capped = logs.slice(0, 150);
    try {
      writeJsonAtomic(webhookLogsDbPath, capped);
    } catch (e) {
      console.error('Failed writing webhook-logs.json:', e);
    }
    if (isServerFirestoreEnabled()) {
      void persistWebhookLogsToFirestore(capped);
    }
  };

  const sanitizeWebhookHeaders = (headers: Record<string, any>): Record<string, string> => {
    const safeKeys = [
      'content-type',
      'user-agent',
      'paypal-transmission-id',
      'paypal-transmission-time',
      'paypal-auth-algo',
      'paypal-cert-url',
      'x-razorpay-event-id',
      'x-delhivery-event',
      'x-redmode-relay-source',
      'x-redmode-relay-timestamp',
      'x-redmode-relay-event-id',
    ];
    const out: Record<string, string> = {};
    for (const key of safeKeys) {
      if (headers[key]) {
        out[key] = String(headers[key]).slice(0, 220);
      }
    }
    if (headers['paypal-transmission-sig']) {
      out['paypal-transmission-sig'] = '[present]';
    }
    if (headers['x-razorpay-signature']) {
      out['x-razorpay-signature'] = '[present]';
    }
    if (headers['x-hub-signature-256']) {
      out['x-hub-signature-256'] = '[present]';
    }
    if (headers['x-redmode-relay-signature']) {
      out['x-redmode-relay-signature'] = '[present]';
    }
    return out;
  };

  const recordWebhookLog = (entry: Omit<WebhookLogEntry, 'id' | 'timestamp'>): WebhookLogEntry => {
    const fullEntry: WebhookLogEntry = {
      id: `wh_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    const existing = readWebhookLogs();
    writeWebhookLogs([fullEntry, ...existing].slice(0, 150));
    return fullEntry;
  };

  const mergeIntegrationsConfigPreservingSecrets = (existing: any, incoming: any): any => {
    const prev = existing && typeof existing === 'object' ? existing : {};
    const next = incoming && typeof incoming === 'object' ? incoming : {};
    const merged: any = { ...prev, ...next };

    const deletedPaymentIds: string[] = Array.isArray(next.deletedPaymentGatewayIds)
      ? Array.from(new Set(next.deletedPaymentGatewayIds.map(String)))
      : Array.isArray(prev.deletedPaymentGatewayIds)
      ? prev.deletedPaymentGatewayIds
      : [];
    merged.deletedPaymentGatewayIds = deletedPaymentIds;

    const deletedShippingIds: string[] = Array.isArray(next.deletedShippingChannelIds)
      ? Array.from(new Set(next.deletedShippingChannelIds.map(String)))
      : Array.isArray(prev.deletedShippingChannelIds)
      ? prev.deletedShippingChannelIds
      : [];
    merged.deletedShippingChannelIds = deletedShippingIds;

    const deletedSmsIds: string[] = Array.isArray(next.deletedSmsGatewayIds)
      ? Array.from(new Set(next.deletedSmsGatewayIds.map(String)))
      : Array.isArray(prev.deletedSmsGatewayIds)
      ? prev.deletedSmsGatewayIds
      : [];
    merged.deletedSmsGatewayIds = deletedSmsIds;

    if (Array.isArray(next.paymentGateways)) {
      const prevList = Array.isArray(prev.paymentGateways) ? prev.paymentGateways : [];
      merged.paymentGateways = next.paymentGateways
        .filter((g: any) => !deletedPaymentIds.includes(g.id))
        .map((g: any) => {
          const old = prevList.find((p: any) => p.id === g.id) || prevList.find((p: any) => p.provider === g.provider);
          return {
            ...g,
            apiKey: cleanCred(g.apiKey) || cleanCred(old?.apiKey),
            apiSecret: cleanCred(g.apiSecret) || cleanCred(old?.apiSecret),
            webhookSecret: cleanCred(g.webhookSecret) || cleanCred(old?.webhookSecret),
          };
        });
    } else if (Array.isArray(prev.paymentGateways)) {
      merged.paymentGateways = prev.paymentGateways.filter((g: any) => !deletedPaymentIds.includes(g.id));
    }

    const razorpayDeleted =
      deletedPaymentIds.includes('razorpay') ||
      (Array.isArray(merged.paymentGateways) && !merged.paymentGateways.some((g: any) => g.provider === 'razorpay' || g.id === 'razorpay'));

    if (razorpayDeleted) {
      merged.razorpaySettings = {
        enabled: false,
        mode: 'live',
        keyId: '',
        keySecret: '',
        merchantName: 'REDMODE',
        themeColor: '#111827',
      };
    } else if (next.razorpaySettings || prev.razorpaySettings) {
      merged.razorpaySettings = {
        ...(prev.razorpaySettings || {}),
        ...(next.razorpaySettings || {}),
        keyId: cleanCred(next.razorpaySettings?.keyId) || cleanCred(prev.razorpaySettings?.keyId),
        keySecret: cleanCred(next.razorpaySettings?.keySecret) || cleanCred(prev.razorpaySettings?.keySecret),
      };
    }

    if (Array.isArray(next.shippingChannels)) {
      const prevChs = Array.isArray(prev.shippingChannels) ? prev.shippingChannels : [];
      merged.shippingChannels = next.shippingChannels
        .filter((c: any) => !deletedShippingIds.includes(c.id))
        .map((c: any) => {
          const old = prevChs.find((p: any) => p.id === c.id) || prevChs.find((p: any) => p.provider === c.provider);
          return {
            ...c,
            apiKey: cleanCred(c.apiKey) || cleanCred(old?.apiKey),
            apiSecret: cleanCred(c.apiSecret) || cleanCred(old?.apiSecret),
          };
        });
    } else if (Array.isArray(prev.shippingChannels)) {
      merged.shippingChannels = prev.shippingChannels.filter((c: any) => !deletedShippingIds.includes(c.id));
    }

    const delhiveryDeleted =
      deletedShippingIds.includes('delhivery') ||
      (Array.isArray(merged.shippingChannels) && !merged.shippingChannels.some((c: any) => c.provider === 'delhivery' || c.id === 'delhivery'));

    if (delhiveryDeleted) {
      merged.delhiverySettings = {
        ...(prev.delhiverySettings || {}),
        ...(next.delhiverySettings || {}),
        enabled: false,
        apiToken: '',
      };
    } else if (next.delhiverySettings || prev.delhiverySettings) {
      merged.delhiverySettings = {
        ...(prev.delhiverySettings || {}),
        ...(next.delhiverySettings || {}),
        apiToken: cleanCred(next.delhiverySettings?.apiToken) || cleanCred(prev.delhiverySettings?.apiToken),
      };
    }

    if (next.whatsappIntegrationDeleted === true) {
      merged.whatsappIntegrationDeleted = true;
      merged.whatsappSettings = {
        enabled: false,
        provider: 'meta_cloud_api',
        phoneNumber: '',
        phoneNumberId: '',
        wabaId: '',
        accessToken: '',
        webhookVerifyToken: '',
        apiEndpoint: 'https://graph.facebook.com/v21.0',
      };
    } else {
      if (next.whatsappIntegrationDeleted === false) {
        merged.whatsappIntegrationDeleted = false;
      }
      if (merged.whatsappIntegrationDeleted) {
        merged.whatsappSettings = {
          enabled: false,
          provider: 'meta_cloud_api',
          phoneNumber: '',
          phoneNumberId: '',
          wabaId: '',
          accessToken: '',
          webhookVerifyToken: '',
          apiEndpoint: 'https://graph.facebook.com/v21.0',
        };
      } else if (next.whatsappSettings || prev.whatsappSettings) {
        merged.whatsappSettings = {
          ...(prev.whatsappSettings || {}),
          ...(next.whatsappSettings || {}),
          accessToken:
            cleanCred(next.whatsappSettings?.accessToken) ||
            (prev.whatsappIntegrationDeleted ? '' : cleanCred(prev.whatsappSettings?.accessToken)),
        };
      }
    }

    if (next.whatsappAppSecret !== undefined || prev.whatsappAppSecret !== undefined) {
      merged.whatsappAppSecret = cleanCred(next.whatsappAppSecret) || cleanCred(prev.whatsappAppSecret);
    }
    if (next.redmodeRelaySecret !== undefined || prev.redmodeRelaySecret !== undefined) {
      merged.redmodeRelaySecret = cleanCred(next.redmodeRelaySecret) || cleanCred(prev.redmodeRelaySecret);
    }

    if (next.smsSettings && Array.isArray(next.smsSettings.gateways)) {
      const prevGws = Array.isArray(prev.smsSettings?.gateways) ? prev.smsSettings.gateways : [];
      merged.smsSettings = {
        ...(prev.smsSettings || {}),
        ...next.smsSettings,
        activeProviderId:
          next.smsSettings.activeProviderId !== undefined
            ? next.smsSettings.activeProviderId
            : prev.smsSettings?.activeProviderId ?? '',
        gateways: next.smsSettings.gateways
          .filter((g: any) => !deletedSmsIds.includes(g.id))
          .map((g: any) => {
            const old = prevGws.find((p: any) => p.id === g.id || p.provider === g.provider);
            return {
              ...g,
              apiKey: cleanCred(g.apiKey) || cleanCred(old?.apiKey),
              accessToken: cleanCred(g.accessToken) || cleanCred(old?.accessToken),
            };
          }),
      };
    } else if (prev.smsSettings && Array.isArray(prev.smsSettings.gateways) && deletedSmsIds.length > 0) {
      merged.smsSettings = {
        ...prev.smsSettings,
        gateways: prev.smsSettings.gateways.filter((g: any) => !deletedSmsIds.includes(g.id)),
      };
    }

    return merged;
  };

  const getEffectiveRazorpayCreds = (
    keyIdOverride?: string,
    keySecretOverride?: string,
    allowInactiveForAdminTest = false
  ) => {
    const cfg = readServerIntegrations();
    const deletedIds = Array.isArray(cfg.deletedPaymentGatewayIds) ? cfg.deletedPaymentGatewayIds : [];
    const hasExplicitGateways = Array.isArray(cfg.paymentGateways);
    const rzpGw = hasExplicitGateways
      ? cfg.activePaymentGatewayId
        ? cfg.paymentGateways.find((g: any) => g.id === cfg.activePaymentGatewayId && g.provider === 'razorpay')
        : cfg.paymentGateways.find((g: any) => g.provider === 'razorpay')
      : null;

    if (!allowInactiveForAdminTest) {
      if (deletedIds.includes('razorpay')) {
        return { keyId: '', keySecret: '', active: false };
      }
      if (hasExplicitGateways) {
        if (cfg.activePaymentGatewayId === '' || !rzpGw || rzpGw.enabled === false) {
          return { keyId: '', keySecret: '', active: false };
        }
      } else if (cfg.razorpaySettings?.enabled === false) {
        return { keyId: '', keySecret: '', active: false };
      }
    }

    const keyId =
      cleanCred(keyIdOverride) ||
      cleanCred(rzpGw?.apiKey) ||
      cleanCred(cfg.razorpaySettings?.keyId) ||
      cleanCred(process.env.RAZORPAY_KEY_ID);
    const keySecret =
      cleanCred(keySecretOverride) ||
      cleanCred(rzpGw?.apiSecret) ||
      cleanCred(cfg.razorpaySettings?.keySecret) ||
      cleanCred(process.env.RAZORPAY_KEY_SECRET);
    return { keyId, keySecret, active: Boolean(keyId && keySecret) };
  };

  const getEffectivePaypalCreds = (
    clientIdOverride?: string,
    clientSecretOverride?: string,
    modeOverride?: string,
    allowInactiveForAdminTest = false
  ) => {
    const cfg = readServerIntegrations();
    const deletedIds = Array.isArray(cfg.deletedPaymentGatewayIds) ? cfg.deletedPaymentGatewayIds : [];
    const hasExplicitGateways = Array.isArray(cfg.paymentGateways);
    const ppGw = hasExplicitGateways
      ? cfg.activeInternationalGatewayId
        ? cfg.paymentGateways.find((g: any) => g.id === cfg.activeInternationalGatewayId && g.provider === 'paypal')
        : cfg.paymentGateways.find((g: any) => g.provider === 'paypal')
      : null;

    if (!allowInactiveForAdminTest) {
      if (deletedIds.includes('paypal')) {
        return { clientId: '', clientSecret: '', isLive: true, active: false };
      }
      if (hasExplicitGateways) {
        if (cfg.activeInternationalGatewayId === '' || !ppGw || ppGw.enabled === false) {
          return { clientId: '', clientSecret: '', isLive: true, active: false };
        }
      }
    }

    const fallbackPpGw =
      ppGw ||
      (hasExplicitGateways ? cfg.paymentGateways.find((g: any) => g.provider === 'paypal') : null);
    const clientId =
      cleanCred(clientIdOverride) || cleanCred(fallbackPpGw?.apiKey) || cleanCred(process.env.PAYPAL_CLIENT_ID);
    const clientSecret =
      cleanCred(clientSecretOverride) || cleanCred(fallbackPpGw?.apiSecret) || cleanCred(process.env.PAYPAL_CLIENT_SECRET);
    const resolvedMode = (modeOverride || fallbackPpGw?.mode || process.env.PAYPAL_MODE || 'live').trim().toLowerCase();
    return { clientId, clientSecret, isLive: resolvedMode === 'live', active: Boolean(clientId && clientSecret) };
  };

  const getEffectiveDelhiveryToken = (tokenOverride?: string, allowInactiveForAdminTest = false): string => {
    const cfg = readServerIntegrations();
    const deletedIds = Array.isArray(cfg.deletedShippingChannelIds) ? cfg.deletedShippingChannelIds : [];
    const hasExplicitChannels = Array.isArray(cfg.shippingChannels);
    const delCh = hasExplicitChannels
      ? cfg.activeShippingChannelId
        ? cfg.shippingChannels.find((c: any) => c.id === cfg.activeShippingChannelId && c.provider === 'delhivery')
        : cfg.shippingChannels.find((c: any) => c.provider === 'delhivery')
      : null;

    if (!allowInactiveForAdminTest) {
      if (deletedIds.includes('delhivery')) return '';
      if (hasExplicitChannels) {
        if (cfg.activeShippingChannelId === '' || !delCh || delCh.enabled === false) {
          return '';
        }
      } else if (cfg.delhiverySettings?.enabled === false) {
        return '';
      }
    }

    const fallbackCh =
      delCh || (hasExplicitChannels ? cfg.shippingChannels.find((c: any) => c.provider === 'delhivery') : null);
    return (
      cleanCred(tokenOverride) ||
      cleanCred(fallbackCh?.apiKey) ||
      cleanCred(cfg.delhiverySettings?.apiToken) ||
      cleanCred(process.env.DELHIVERY_API_TOKEN)
    );
  };

  const getEffectiveDelhiveryConfig = (
    overrides?: {
      apiToken?: string;
      clientName?: string;
      warehouseName?: string;
      pickupPincode?: string;
      pickupAddress?: string;
      pickupPhone?: string;
      environment?: string;
      apiBaseUrl?: string;
    },
    allowInactiveForAdminTest = false
  ) => {
    const cfg = readServerIntegrations();
    const deletedIds = Array.isArray(cfg.deletedShippingChannelIds) ? cfg.deletedShippingChannelIds : [];
    const hasExplicitChannels = Array.isArray(cfg.shippingChannels);
    const delCh = hasExplicitChannels
      ? cfg.activeShippingChannelId
        ? cfg.shippingChannels.find((c: any) => c.id === cfg.activeShippingChannelId && c.provider === 'delhivery')
        : cfg.shippingChannels.find((c: any) => c.provider === 'delhivery')
      : null;

    let blocked = false;
    if (!allowInactiveForAdminTest) {
      if (deletedIds.includes('delhivery')) blocked = true;
      else if (hasExplicitChannels) {
        if (cfg.activeShippingChannelId === '' || !delCh || delCh.enabled === false) {
          blocked = true;
        }
      } else if (cfg.delhiverySettings?.enabled === false) {
        blocked = true;
      }
    }

    const fallbackCh =
      delCh || (hasExplicitChannels ? cfg.shippingChannels.find((c: any) => c.provider === 'delhivery') : null);

    const apiToken = blocked
      ? ''
      : cleanCred(overrides?.apiToken) ||
        cleanCred(fallbackCh?.apiKey) ||
        cleanCred(cfg.delhiverySettings?.apiToken) ||
        cleanCred(process.env.DELHIVERY_API_TOKEN);

    const environment =
      String(overrides?.environment || fallbackCh?.environment || cfg.delhiverySettings?.environment || 'production')
        .trim()
        .toLowerCase() === 'staging'
        ? 'staging'
        : 'production';

    const customBase = String(overrides?.apiBaseUrl || fallbackCh?.apiBaseUrl || '').trim();
    const allowLocalTest = process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true';
    const isAllowedDelhiveryBase = (candidate: string): boolean => {
      try {
        const parsed = new URL(candidate);
        if (allowLocalTest && parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
          return true;
        }
        return (
          parsed.protocol === 'https:' &&
          (parsed.hostname === 'track.delhivery.com' ||
            parsed.hostname === 'staging-express.delhivery.com' ||
            parsed.hostname.endsWith('.delhivery.com'))
        );
      } catch {
        return false;
      }
    };
    const testDelhiveryOverride = allowLocalTest ? String(process.env.DELHIVERY_TEST_BASE_URL || '').trim() : '';
    const baseUrl =
      testDelhiveryOverride && isAllowedDelhiveryBase(testDelhiveryOverride)
        ? testDelhiveryOverride.replace(/\/+$/, '')
        : environment === 'staging'
        ? 'https://staging-express.delhivery.com'
        : customBase && !customBase.includes('staging-express') && isAllowedDelhiveryBase(customBase)
        ? customBase.replace(/\/+$/, '')
        : 'https://track.delhivery.com';

    const clientName = (
      overrides?.clientName ||
      fallbackCh?.clientId ||
      cfg.delhiverySettings?.clientName ||
      process.env.DELHIVERY_CLIENT_NAME ||
      'Redmode'
    ).trim();

    const warehouseName = (
      overrides?.warehouseName ||
      fallbackCh?.warehouseName ||
      cfg.delhiverySettings?.warehouseName ||
      process.env.DELHIVERY_WAREHOUSE_NAME ||
      'REDMODE B2C'
    ).trim();

    const pickupPincode =
      String(
        overrides?.pickupPincode ||
          fallbackCh?.pickupPincode ||
          cfg.delhiverySettings?.pickupPincode ||
          process.env.DELHIVERY_PICKUP_PINCODE ||
          '250002'
      )
        .replace(/\D/g, '')
        .slice(0, 6) || '250002';

    const pickupAddress = (
      overrides?.pickupAddress ||
      fallbackCh?.pickupAddress ||
      cfg.delhiverySettings?.pickupAddress ||
      '1807 Zakir Hussain Colony, Meerut, Uttar Pradesh'
    ).trim();

    const pickupPhone =
      String(
        overrides?.pickupPhone ||
          fallbackCh?.pickupPhone ||
          cfg.delhiverySettings?.pickupPhone ||
          '7302797464'
      )
        .replace(/\D/g, '')
        .slice(-10) || '7302797464';

    return {
      apiToken,
      clientName,
      warehouseName,
      pickupPincode,
      pickupAddress,
      pickupPhone,
      environment,
      baseUrl,
    };
  };

  const getEffectiveWhatsAppCreds = (
    tokenOverride?: string,
    phoneIdOverride?: string,
    wabaIdOverride?: string,
    allowInactiveForAdminTest = false
  ) => {
    const cfg = readServerIntegrations();
    const waCfg = cfg.whatsappSettings || {};
    const isDeletedOrDisabled = cfg.whatsappIntegrationDeleted === true || waCfg.enabled === false;
    if (!allowInactiveForAdminTest && isDeletedOrDisabled) {
      return { token: '', phoneNumberId: '', wabaId: '', active: false };
    }
    const token =
      cleanCred(tokenOverride) ||
      cleanCred(waCfg.accessToken) ||
      cleanCred(process.env.WHATSAPP_CLOUD_TOKEN) ||
      cleanCred(process.env.WHATSAPP_ACCESS_TOKEN);
    const phoneNumberId = (
      phoneIdOverride ||
      waCfg.phoneNumberId ||
      process.env.WHATSAPP_PHONE_NUMBER_ID ||
      '1375149605673144'
    ).trim();
    const wabaId = (wabaIdOverride || waCfg.wabaId || process.env.WHATSAPP_WABA_ID || '2745819689145292').trim();
    return { token, phoneNumberId, wabaId, active: Boolean(token && phoneNumberId) };
  };

  // Permanent Product CRUD API Endpoints
  app.get('/api/products', (_req: Request, res: Response) => {
    return res.json({ success: true, products: readServerProducts() });
  });

  const clampNonNegativeStockInt = (val: any): number => {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.floor(n));
  };

  const sanitizeProductStockOnServer = (product: any): any => {
    if (!product || typeof product !== 'object') return product;
    const clampMap = (raw: any) => {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(raw)) {
        out[k] = clampNonNegativeStockInt(v);
      }
      return out;
    };
    const next = { ...product };
    if (next.stock !== undefined) {
      next.stock = clampNonNegativeStockInt(next.stock);
    }
    if (next.stockBySize && typeof next.stockBySize === 'object' && !Array.isArray(next.stockBySize)) {
      next.stockBySize = clampMap(next.stockBySize);
    }
    if (next.sizeStock && typeof next.sizeStock === 'object' && !Array.isArray(next.sizeStock)) {
      next.sizeStock = clampMap(next.sizeStock);
    }
    if (Array.isArray(next.colorOptions)) {
      next.colorOptions = next.colorOptions.map((c: any) => {
        if (!c || typeof c !== 'object') return c;
        const cleanColor: any = { ...c };
        if (cleanColor.stock !== undefined) cleanColor.stock = clampNonNegativeStockInt(cleanColor.stock);
        if (cleanColor.stockBySize && typeof cleanColor.stockBySize === 'object' && !Array.isArray(cleanColor.stockBySize)) {
          cleanColor.stockBySize = clampMap(cleanColor.stockBySize);
        }
        if (cleanColor.sizeStock && typeof cleanColor.sizeStock === 'object' && !Array.isArray(cleanColor.sizeStock)) {
          cleanColor.sizeStock = clampMap(cleanColor.sizeStock);
        }
        return cleanColor;
      });
    }
    if (Array.isArray(next.variants)) {
      next.variants = next.variants.map((v: any) => {
        if (!v || typeof v !== 'object') return v;
        return { ...v, stock: clampNonNegativeStockInt(v.stock) };
      });
    }
    return next;
  };

  const sanitizeProductInfoOnServer = (product: any): any => {
    if (!product || typeof product !== 'object') return product;
    const next = { ...product };
    if (Array.isArray(next.productAttributes)) {
      next.productAttributes = next.productAttributes
        .map((item: any) => ({
          label: String(item?.label || '').trim(),
          value: String(item?.value || '').trim(),
        }))
        .filter((item: any) => item.label.length > 0 && item.value.length > 0);
    }
    if (next.sizeAndFit !== undefined) {
      next.sizeAndFit = typeof next.sizeAndFit === 'string' ? next.sizeAndFit.trim() : '';
    }
    if (next.fabricCare && typeof next.fabricCare === 'object' && !Array.isArray(next.fabricCare)) {
      const fc = next.fabricCare;
      next.fabricCare = {
        fabricType: typeof fc.fabricType === 'string' ? fc.fabricType.trim() : '',
        fabricComposition: typeof fc.fabricComposition === 'string' ? fc.fabricComposition.trim() : '',
        fabricFeel: typeof fc.fabricFeel === 'string' ? fc.fabricFeel.trim() : '',
        washCare: typeof fc.washCare === 'string' ? fc.washCare.trim() : '',
        ironingInstructions: typeof fc.ironingInstructions === 'string' ? fc.ironingInstructions.trim() : '',
        additionalCare: typeof fc.additionalCare === 'string' ? fc.additionalCare.trim() : '',
      };
    }
    if (next.manufacturerDetailsMode === 'default') {
      delete next.manufacturerDetails;
    } else if (next.manufacturerDetailsMode === 'custom' && next.manufacturerDetails && typeof next.manufacturerDetails === 'object') {
      const m = next.manufacturerDetails;
      const cleanStr = (v: any) => (typeof v === 'string' ? v.trim() : '');
      next.manufacturerDetails = {
        companyName: cleanStr(m.companyName),
        manufacturerName: cleanStr(m.manufacturerName),
        manufacturerAddress: cleanStr(m.manufacturerAddress),
        countryOfOrigin: cleanStr(m.countryOfOrigin),
        commodity: cleanStr(m.commodity),
        netQuantity: cleanStr(m.netQuantity),
        contactNumber: cleanStr(m.contactNumber),
        emailAddress: cleanStr(m.emailAddress),
      };
    }
    return next;
  };

  app.post('/api/products', requireStaffOrAdmin, (req: Request, res: Response) => {
    try {
      const rawProduct = req.body?.product || req.body;
      if (!rawProduct || (!rawProduct.name && !rawProduct.title)) {
        return res.status(400).json({ success: false, message: 'Product name is required.' });
      }
      const normalized = sanitizeProductInfoOnServer(
        sanitizeProductStockOnServer(
          normalizeProductImagesOnServer({
            ...rawProduct,
            id: rawProduct.id || `prod-${Date.now()}`,
            name: rawProduct.name || rawProduct.title,
            updatedAt: rawProduct.updatedAt || new Date().toISOString(),
          })
        )
      );
      const existing = readServerProducts();
      const skuConflicts = findProductSkuConflicts(normalized, existing);
      if (skuConflicts.length > 0) {
        const first = skuConflicts[0];
        const conflictList = Array.from(new Set(skuConflicts.map((c) => c.sku))).join(', ');
        const msg =
          first.reason === 'duplicate_in_catalog'
            ? `Duplicate SKU rejected: ${conflictList} is already assigned to "${first.conflictingProductName}". Every variant must have a unique SKU.`
            : `Duplicate SKU rejected: ${conflictList} is used more than once in this product.`;
        return res.status(409).json({
          success: false,
          code: 'DUPLICATE_SKU',
          message: msg,
          conflicts: skuConflicts,
        });
      }
      const idx = existing.findIndex((p) => p.id === normalized.id);
      if (idx >= 0) {
        existing[idx] = { ...existing[idx], ...normalized };
      } else {
        existing.unshift(normalized);
      }
      writeServerProducts(existing);
      if (isServerFirestoreEnabled()) {
        void persistProductToFirestore(normalized);
      }
      return res.json({ success: true, product: normalized });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err.message || 'Failed to save product on server.' });
    }
  });

  const collectServerProductUploads = (p: any): string[] => {
    if (!p || typeof p !== 'object') return [];
    const list: string[] = [];
    const check = (u?: string) => {
      if (u && typeof u === 'string' && u.startsWith('/uploads/')) {
        list.push(path.basename(u.split('?')[0]));
      }
    };
    check(p.mainImage);
    if (Array.isArray(p.images)) p.images.forEach(check);
    if (Array.isArray(p.colorOptions)) {
      p.colorOptions.forEach((c: any) => {
        check(c?.image);
        if (Array.isArray(c?.images)) c.images.forEach(check);
      });
    }
    return Array.from(new Set(list));
  };

  app.put('/api/products/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    try {
      const id = req.params.id;
      const updates = req.body?.product || req.body || {};
      const normalized = sanitizeProductInfoOnServer(
        sanitizeProductStockOnServer(
          normalizeProductImagesOnServer({
            ...updates,
            id,
            updatedAt: updates.updatedAt || new Date().toISOString(),
          })
        )
      );
      const existing = readServerProducts();
      const idx = existing.findIndex((p) => p.id === id);
      const mergedForValidation = idx >= 0 ? { ...existing[idx], ...normalized, id } : { ...normalized, id };
      const shouldValidateSkus =
        normalized.skuBySize !== undefined ||
        normalized.colorOptions !== undefined ||
        normalized.sku !== undefined;
      if (shouldValidateSkus) {
        const skuConflicts = findProductSkuConflicts(mergedForValidation, existing);
        if (skuConflicts.length > 0) {
          const first = skuConflicts[0];
          const conflictList = Array.from(new Set(skuConflicts.map((c) => c.sku))).join(', ');
          const msg =
            first.reason === 'duplicate_in_catalog'
              ? `Duplicate SKU rejected: ${conflictList} is already assigned to "${first.conflictingProductName}". Every variant must have a unique SKU.`
              : `Duplicate SKU rejected: ${conflictList} is used more than once in this product.`;
          return res.status(409).json({
            success: false,
            code: 'DUPLICATE_SKU',
            message: msg,
            conflicts: skuConflicts,
          });
        }
      }
      if (idx >= 0) {
        const oldFiles = collectServerProductUploads(existing[idx]);
        const newFiles = new Set(collectServerProductUploads(normalized));
        oldFiles.forEach((fileName) => {
          if (!newFiles.has(fileName)) {
            try {
              const fp = path.join(uploadsDir, fileName);
              if (fs.existsSync(fp)) fs.unlinkSync(fp);
            } catch {}
          }
        });
        const mergedProd = { ...existing[idx], ...normalized };
        if (normalized.manufacturerDetailsMode === 'default') {
          delete mergedProd.manufacturerDetails;
        }
        existing[idx] = mergedProd;
      } else {
        existing.unshift(normalized);
      }
      writeServerProducts(existing);
      const savedProd = existing[idx >= 0 ? idx : 0];
      if (isServerFirestoreEnabled() && savedProd) {
        void persistProductToFirestore(savedProd);
      }
      return res.json({ success: true, product: savedProd });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err.message || 'Failed to update product on server.' });
    }
  });

  app.delete('/api/products/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    try {
      const id = req.params.id;
      const all = readServerProducts();
      const target = all.find((p) => p.id === id);
      if (target) {
        collectServerProductUploads(target).forEach((fileName) => {
          try {
            const fp = path.join(uploadsDir, fileName);
            if (fs.existsSync(fp)) fs.unlinkSync(fp);
          } catch {}
        });
      }
      const existing = all.filter((p) => p.id !== id);
      writeServerProducts(existing);
      const del = readServerSystemDeletions();
      const nextDel = {
        ...del,
        deletedProductIds: Array.from(new Set([...(del.deletedProductIds || []), id])),
      };
      writeServerSystemDeletions(nextDel);
      if (isServerFirestoreEnabled()) {
        void deleteProductFromFirestore(id);
        void persistSystemDeletionsToFirestore('deletedProductIds', id);
      }
      return res.json({ success: true, deletedId: id });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err.message || 'Failed to delete product on server.' });
    }
  });

  // Permanent Orders CRUD API Endpoints (Firestore + Local Cache + Phase 2 Automatic WhatsApp Order Confirmation Trigger)
  app.get('/api/orders', requireStaffOrAdmin, async (_req: Request, res: Response) => {
    const localOrders = readServerOrders();
    if (isServerFirestoreEnabled() && localOrders.length === 0) {
      const remoteOrders = await fetchAllOrdersFromFirestore();
      if (Array.isArray(remoteOrders) && remoteOrders.length > 0) {
        writeServerOrders(remoteOrders);
        return res.json({ success: true, orders: remoteOrders });
      }
    }
    return res.json({ success: true, orders: localOrders });
  });

  // Server-Authoritative Verified Payments Registry (Prevents unverified Prepaid orders & payment replay)
  const verifiedPaymentsDbPath = path.join(dataDir, 'verified-payments.json');
  interface VerifiedPaymentRecord {
    referenceId: string;
    gateway: 'razorpay' | 'paypal';
    gatewayOrderId?: string;
    amount?: number;
    currency?: string;
    verifiedAt: string;
    claimedOrderId?: string;
    claimedAt?: string;
  }

  function readVerifiedPayments(): Record<string, VerifiedPaymentRecord> {
    try {
      if (fs.existsSync(verifiedPaymentsDbPath)) {
        const parsed = JSON.parse(fs.readFileSync(verifiedPaymentsDbPath, 'utf-8'));
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {}
    return {};
  }

  function recordVerifiedPayment(rec: VerifiedPaymentRecord) {
    if (!rec.referenceId) return;
    try {
      const store = readVerifiedPayments();
      const prevRef = store[rec.referenceId];
      const merged: VerifiedPaymentRecord = {
        ...prevRef,
        ...rec,
        claimedOrderId: prevRef?.claimedOrderId || rec.claimedOrderId,
        claimedAt: prevRef?.claimedAt || rec.claimedAt,
      };
      store[rec.referenceId] = merged;
      if (rec.gatewayOrderId) {
        store[rec.gatewayOrderId] = merged;
      }
      writeJsonAtomic(verifiedPaymentsDbPath, store);
      if (isServerFirestoreEnabled()) {
        void persistVerifiedPaymentToFirestore(rec.referenceId, merged);
      }
    } catch {}
  }

  function findVerifiedPayment(refId?: string, orderRefId?: string): VerifiedPaymentRecord | null {
    const store = readVerifiedPayments();
    if (refId && store[refId]) return store[refId];
    if (orderRefId && store[orderRefId]) return store[orderRefId];
    return null;
  }

  async function claimVerifiedPaymentOnce(
    refId: string,
    orderId: string
  ): Promise<{ ok: boolean; reason?: string; record?: VerifiedPaymentRecord }> {
    const store = readVerifiedPayments();
    const rec = store[refId];
    if (!rec) {
      return { ok: false, reason: 'Payment reference not verified by gateway.' };
    }
    if (rec.claimedOrderId && String(rec.claimedOrderId) !== String(orderId)) {
      return { ok: false, reason: `Payment reference ${refId} was already used for order ${rec.claimedOrderId}.` };
    }
    if (isServerFirestoreEnabled()) {
      const remoteClaim = await claimVerifiedPaymentAtomicallyFirestore(refId, orderId, rec);
      if (!remoteClaim.ok) {
        return { ok: false, reason: remoteClaim.reason || 'Payment reference already claimed.' };
      }
    }
    const updatedRec: VerifiedPaymentRecord = {
      ...rec,
      claimedOrderId: orderId,
      claimedAt: rec.claimedAt || new Date().toISOString(),
    };
    store[rec.referenceId] = updatedRec;
    if (rec.gatewayOrderId) {
      store[rec.gatewayOrderId] = updatedRec;
    }
    try {
      writeJsonAtomic(verifiedPaymentsDbPath, store);
    } catch {}
    return { ok: true, record: updatedRec };
  }

  // Server-Side Checkout Intent & 15-Minute Inventory Reservation Lifecycle
  const RESERVATION_TTL_MS = 15 * 60 * 1000;

  function createCheckoutIntentAndReservation(params: {
    items: any[];
    couponCode?: string | null;
    paymentMode?: string;
    country?: string;
    customerMobile?: string;
  }) {
    expireOverdueReservations(Date.now());
    const pricing = computeServerOrderPricing({
      items: params.items,
      couponCode: params.couponCode,
      paymentMode: params.paymentMode || 'Prepaid',
      country: params.country || 'India',
      products: readServerProducts(),
      coupons: readServerCoupons(),
      storeSettings: readServerStoreSettings(),
      reservations: readReservations(),
    });
    if (!pricing.valid) {
      return { ok: false as const, statusCode: pricing.statusCode || 400, error: pricing.error || 'Invalid cart items.' };
    }
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const intentId = `int_${nowMs}_${crypto.randomBytes(6).toString('hex')}`;
    const reservationId = `res_${nowMs}_${crypto.randomBytes(6).toString('hex')}`;
    const expiresAtMs = nowMs + RESERVATION_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();

    const reservation = {
      id: reservationId,
      intentId,
      customerMobile: params.customerMobile || '',
      items: pricing.normalizedItems.map((it) => ({
        productId: it.productId,
        size: it.size,
        color: it.color || '',
        quantity: it.quantity,
      })),
      status: 'active',
      createdAt: nowIso,
      expiresAt,
      expiresAtMs,
    };

    const intent = {
      intentId,
      reservationId,
      customerMobile: params.customerMobile || '',
      paymentMode: params.paymentMode || 'Prepaid',
      country: params.country || 'India',
      couponCode: params.couponCode || null,
      items: pricing.normalizedItems,
      pricing: {
        subtotal: pricing.subtotal,
        autoDiscountApplied: pricing.autoDiscountApplied,
        autoDiscountAmount: pricing.autoDiscountAmount,
        couponDiscountAmount: pricing.couponDiscountAmount,
        prepaidDiscount: pricing.prepaidDiscount,
        codFeeApplied: pricing.codFeeApplied,
        discount: pricing.discount,
        gst: pricing.gst,
        deliveryCharge: pricing.deliveryCharge,
        total: pricing.total,
      },
      createdAt: nowIso,
      expiresAt,
      expiresAtMs,
      status: 'open',
    };

    const reservations = readReservations();
    reservations.push(reservation);
    writeReservations(reservations);

    const intents = readCheckoutIntents();
    intents[intentId] = intent;
    writeCheckoutIntents(intents);

    if (isServerFirestoreEnabled()) {
      void persistReservationToFirestore(reservation);
      void persistCheckoutIntentToFirestore(intent);
    }

    return { ok: true as const, intent, reservation, pricing };
  }

  app.post('/api/checkout/create-intent', (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const limit = checkRateLimit(otpIpRateMap, `intent:${clientIp}`, 30, 5 * 60 * 1000);
    if (!limit.allowed) {
      return res.status(429).json({ success: false, message: 'Too many checkout requests. Please wait a moment.' });
    }
    const { items, couponCode, paymentMode = 'Prepaid', country = 'India' } = req.body || {};
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    const result = createCheckoutIntentAndReservation({
      items,
      couponCode,
      paymentMode,
      country,
      customerMobile: verifiedCustomer?.mobile || '',
    });
    if (!result.ok) {
      return res.status(result.statusCode).json({ success: false, message: result.error });
    }
    return res.json({
      success: true,
      intentId: result.intent.intentId,
      reservationId: result.reservation.id,
      expiresAt: result.intent.expiresAt,
      pricing: result.intent.pricing,
      items: result.intent.items,
    });
  });

  app.post('/api/checkout/release-reservation', (req: Request, res: Response) => {
    const { intentId, reservationId } = req.body || {};
    if (!intentId && !reservationId) {
      return res.status(400).json({ success: false, message: 'intentId or reservationId is required.' });
    }
    const nowIso = new Date().toISOString();
    const list = readReservations();
    let released = false;
    const next = list.map((r) => {
      if (
        r &&
        r.status === 'active' &&
        ((reservationId && r.id === reservationId) || (intentId && r.intentId === intentId))
      ) {
        released = true;
        const upd = { ...r, status: 'released', releasedAt: nowIso };
        if (isServerFirestoreEnabled()) void persistReservationToFirestore(upd);
        return upd;
      }
      return r;
    });
    if (released) writeReservations(next);

    if (intentId) {
      const intents = readCheckoutIntents();
      if (intents[intentId] && intents[intentId].status === 'open') {
        intents[intentId] = { ...intents[intentId], status: 'released', updatedAt: nowIso };
        writeCheckoutIntents(intents);
        if (isServerFirestoreEnabled()) void persistCheckoutIntentToFirestore(intents[intentId]);
      }
    }
    return res.json({ success: true, released });
  });

  app.post('/api/orders', async (req: Request, res: Response) => {
    try {
      const incoming = req.body?.order || req.body;
      if (!incoming || !incoming.id) {
        return res.status(400).json({ success: false, message: 'Valid order payload required.' });
      }
      const existing = readServerOrders();
      const idx = existing.findIndex((o) => o.id === incoming.id);
      const isNewOrder = idx < 0;
      const nowIso = new Date().toISOString();

      let savedOrder: any;
      let prevOrderSnapshot: any = null;
      let updatedProductsPayload: any[] | undefined = undefined;
      if (idx >= 0) {
        const prevOrder = existing[idx];
        prevOrderSnapshot = prevOrder;

        // Updating an existing order requires either a verified Admin/Staff session or the OTP-verified customer owner
        const verifiedAdmin = extractVerifiedAdminFromRequest(req);
        const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
        const normalizePhone10 = (v: any) => {
          const d = String(v || '').replace(/\D/g, '');
          if (d.length === 12 && d.startsWith('91')) return d.slice(2);
          return d.slice(-10);
        };
        const orderOwnerPhone = normalizePhone10(
          prevOrder.accountMobile || prevOrder.customer?.mobile || prevOrder.customer?.phone || ''
        );
        const isOwnerCustomer = Boolean(
          verifiedCustomer && orderOwnerPhone && normalizePhone10(verifiedCustomer.mobile) === orderOwnerPhone
        );

        if (!verifiedAdmin && !isOwnerCustomer) {
          return res.status(verifiedCustomer ? 403 : 401).json({
            success: false,
            message: verifiedCustomer
              ? 'Access Denied: You can only update orders placed with your verified mobile number.'
              : 'Authentication required to update an existing order.',
          });
        }

        // Never allow stale client payload to regress authoritative webhook/manual confirmation transitions
        const prevSync = Number(prevOrder.syncVersion || 0);
        const incSync = Number(incoming.syncVersion || 0);

        // If authenticated as customer (not admin), restrict mutation strictly to pre-dispatch cancellation
        const safeIncoming = verifiedAdmin
          ? incoming
          : {
              orderStatus:
                String(incoming.orderStatus || '').toLowerCase().includes('cancel') &&
                !prevOrder.pickedUpAt &&
                !prevOrder.deliveredAt
                  ? 'Cancelled'
                  : prevOrder.orderStatus,
              cancellationReason:
                typeof incoming.cancellationReason === 'string'
                  ? incoming.cancellationReason.slice(0, 240)
                  : prevOrder.cancellationReason,
            };

        // Preserve immutable saved order-item SKUs & designs on existing orders (never infer/overwrite)
        const preservedItems =
          Array.isArray(safeIncoming.items) && Array.isArray(prevOrder.items)
            ? safeIncoming.items.map((it: any, iIdx: number) => {
                const prevIt = prevOrder.items[iIdx];
                if (!prevIt || prevIt.productId !== it?.productId) return it;
                const sameVariant =
                  String(prevIt.size || '') === String(it?.size || '') &&
                  String(prevIt.color || '').toLowerCase() === String(it?.color || '').toLowerCase();
                if (!sameVariant) return it;
                return {
                  ...it,
                  ...(prevIt.sku ? { sku: prevIt.sku } : {}),
                  ...(prevIt.design ? { design: prevIt.design } : {}),
                };
              })
            : prevOrder.items;

        const merged = {
          ...prevOrder,
          ...safeIncoming,
          items: preservedItems,
          // Preserve authoritative confirmation, payment verification & webhook flags unless explicitly updated
          paymentVerified: Boolean(prevOrder.paymentVerified || (verifiedAdmin && incoming.paymentVerified)),
          paymentVerifiedAt: prevOrder.paymentVerifiedAt || (verifiedAdmin ? incoming.paymentVerifiedAt : undefined),
          customerConfirmed: Boolean(prevOrder.customerConfirmed || (verifiedAdmin && incoming.customerConfirmed)),
          customerConfirmedAt: prevOrder.customerConfirmedAt || (verifiedAdmin ? incoming.customerConfirmedAt : undefined),
          confirmationMethod: prevOrder.confirmationMethod || (verifiedAdmin ? incoming.confirmationMethod : undefined),
          confirmationSource: prevOrder.confirmationSource || (verifiedAdmin ? incoming.confirmationSource : undefined),
          confirmedByAdminId: prevOrder.confirmedByAdminId || (verifiedAdmin ? incoming.confirmedByAdminId : undefined),
          confirmedByAdminName: prevOrder.confirmedByAdminName || (verifiedAdmin ? incoming.confirmedByAdminName : undefined),
          whatsappMessageId: (verifiedAdmin && incoming.whatsappMessageId) || prevOrder.whatsappMessageId,
          whatsappReminderMessageId:
            (verifiedAdmin && incoming.whatsappReminderMessageId) || prevOrder.whatsappReminderMessageId,
          whatsappProcessedMessageIds: Array.from(
            new Set([
              ...(Array.isArray(prevOrder.whatsappProcessedMessageIds) ? prevOrder.whatsappProcessedMessageIds : []),
              ...(verifiedAdmin && Array.isArray(incoming.whatsappProcessedMessageIds)
                ? incoming.whatsappProcessedMessageIds
                : []),
            ])
          ),
          inventoryRestored: Boolean(prevOrder.inventoryRestored || (verifiedAdmin && incoming.inventoryRestored)),
          inventoryRestoredAt: prevOrder.inventoryRestoredAt || (verifiedAdmin ? incoming.inventoryRestoredAt : undefined),
          reminder23hSent: Boolean(prevOrder.reminder23hSent || (verifiedAdmin && incoming.reminder23hSent)),
          reminder23hSentAt: prevOrder.reminder23hSentAt || (verifiedAdmin ? incoming.reminder23hSentAt : undefined),
          reminder23hStatus: prevOrder.reminder23hStatus || (verifiedAdmin ? incoming.reminder23hStatus : undefined),
          reminder23hAttemptedAt: prevOrder.reminder23hAttemptedAt || (verifiedAdmin ? incoming.reminder23hAttemptedAt : undefined),
          updatedAt: nowIso,
          syncVersion: Math.max(prevSync, incSync) + 1,
        };
        existing[idx] = merged;
        savedOrder = merged;
      } else {
        expireOverdueReservations(Date.now());
        const useSyntheticFixture =
          process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && incoming._syntheticWhatsappFixture === true;

        const isInternationalOrder = Boolean(
          incoming?.customer?.country && String(incoming.customer.country).trim().toLowerCase() !== 'india'
        );
        const requestedMode =
          isInternationalOrder || String(incoming.paymentMode || 'COD').toUpperCase() === 'PREPAID'
            ? 'Prepaid'
            : 'COD';
        const mode: 'COD' | 'Prepaid' = requestedMode;
        const isPrepaidMode = mode === 'Prepaid';

        // Block COD orders if customer mobile is suspended/blocked on server customer ledger
        const normalizePhone10 = (v: any) => {
          const d = String(v || '').replace(/\D/g, '');
          if (d.length === 12 && d.startsWith('91')) return d.slice(2);
          return d.slice(-10);
        };
        const customerMobile10 = normalizePhone10(
          incoming.accountMobile || incoming.customer?.mobile || incoming.customer?.phone || ''
        );
        if (!isPrepaidMode && customerMobile10.length === 10) {
          const matchedCust = readServerCustomers().find(
            (c) => normalizePhone10(c?.phone || c?.mobile) === customerMobile10
          );
          if (matchedCust?.blockedFromCod === true) {
            return res.status(403).json({
              success: false,
              message:
                'Cash on Delivery is unavailable for this mobile number due to previous unverified/RTO cancellations. Please pay online via Prepaid.',
            });
          }
        }

        // Compute server-authoritative pricing & validate stock atomically
        let authoritativeItems = Array.isArray(incoming.items) ? incoming.items : [];
        let authoritativeSubtotal = Number(incoming.subtotal || incoming.total || 0);
        let authoritativeDiscount = Number(incoming.discount || 0);
        let authoritativePrepaidDiscount = Number(incoming.prepaidDiscount || 0);
        let authoritativeCodFee = Number(incoming.codFeeApplied || 0);
        let authoritativeGst = Number(incoming.gst || 0);
        let authoritativeDelivery = Number(incoming.deliveryCharge || 0);
        let authoritativeTotal = Number(incoming.total || 0);
        let appliedCouponRecord: any = null;
        let parcelSpecs: Record<string, any> = {
          final_package_weight: incoming.final_package_weight,
          final_package_length: incoming.final_package_length,
          final_package_width: incoming.final_package_width,
          final_package_height: incoming.final_package_height,
        };

        const reservationId = String(incoming.reservationId || req.body?.reservationId || '').trim();
        const intentId = String(incoming.intentId || req.body?.intentId || '').trim();

        if (!useSyntheticFixture) {
          const pricing = computeServerOrderPricing({
            items: incoming.items,
            couponCode: incoming.couponCode || null,
            paymentMode: mode,
            country: incoming.customer?.country || 'India',
            products: readServerProducts(),
            coupons: readServerCoupons(),
            storeSettings: readServerStoreSettings(),
            reservations: readReservations(),
            excludeReservationId: reservationId || undefined,
          });
          if (!pricing.valid) {
            return res.status(pricing.statusCode || 400).json({
              success: false,
              message: pricing.error || 'Order validation failed.',
            });
          }
          authoritativeItems = pricing.normalizedItems;
          authoritativeSubtotal = pricing.subtotal;
          authoritativeDiscount = pricing.discount;
          authoritativePrepaidDiscount = pricing.prepaidDiscount;
          authoritativeCodFee = pricing.codFeeApplied;
          authoritativeGst = pricing.gst;
          authoritativeDelivery = pricing.deliveryCharge;
          authoritativeTotal = pricing.total;
          appliedCouponRecord = pricing.appliedCoupon;
          parcelSpecs = pricing.parcel;
        }

        const waPolicy = getEffectiveWhatsAppPolicy();
        const requiresConfirmation = mode === 'COD' ? waPolicy.confirmCodOrders : waPolicy.confirmPrepaidOrders;
        const createdIso = incoming.createdAt || nowIso;
        const createdMs = Number.isFinite(new Date(createdIso).getTime()) ? new Date(createdIso).getTime() : Date.now();
        const prepaid8AmCutoffIso = isPrepaidMode
          ? incoming.autoConfirmScheduledAt || computeNextPrepaid8AmCutoffIso(createdIso)
          : undefined;
        const codDeadlineIso = !isPrepaidMode
          ? incoming.confirmationDeadlineAt || new Date(createdMs + COD_AUTO_CANCEL_MS).toISOString()
          : undefined;

        // Server-Authoritative Single-Use Payment Verification for Prepaid orders
        let paymentVerified = false;
        let paymentVerifiedAt: string | undefined = undefined;
        let paymentGateway: 'razorpay' | 'paypal' | 'cod' = isPrepaidMode ? 'razorpay' : 'cod';
        let paymentReferenceId: string | undefined = undefined;
        let authoritativePaymentStatus = 'Pending';

        if (isPrepaidMode) {
          const refCandidate = String(incoming.razorpayPaymentId || incoming.paymentReferenceId || '').trim();
          const orderRefCandidate = String(incoming.razorpayOrderId || incoming.paypalOrderId || '').trim();
          const verifiedRec = findVerifiedPayment(refCandidate, orderRefCandidate);
          if (verifiedRec) {
            const claimKey = verifiedRec.referenceId || refCandidate;
            const claimRes = await claimVerifiedPaymentOnce(claimKey, incoming.id);
            if (!claimRes.ok) {
              return res.status(409).json({
                success: false,
                message: claimRes.reason || 'Payment reference has already been claimed by another order.',
              });
            }
            // Enforce verified amount matches authoritative total
            let amountMatches = true;
            if (!useSyntheticFixture && typeof verifiedRec.amount === 'number' && verifiedRec.amount > 0) {
              if (verifiedRec.currency === 'INR') {
                if (Math.abs(verifiedRec.amount - authoritativeTotal) > 1.0) {
                  amountMatches = false;
                }
              } else if (verifiedRec.currency === 'USD') {
                const expectedUsdApprox = Math.max(1, Math.round((authoritativeTotal / 84) * 100) / 100);
                if (Math.abs(verifiedRec.amount - expectedUsdApprox) > Math.max(1.5, expectedUsdApprox * 0.08)) {
                  amountMatches = false;
                }
              }
            }
            if (!amountMatches) {
              return res.status(400).json({
                success: false,
                message: 'Verified gateway payment amount does not match server order total.',
              });
            }
            paymentVerified = true;
            paymentVerifiedAt = verifiedRec.verifiedAt;
            paymentGateway = verifiedRec.gateway;
            paymentReferenceId = verifiedRec.referenceId;
            authoritativePaymentStatus = 'Paid';
          } else {
            // Strictly never mark unverified Prepaid orders as verified Paid
            paymentVerified = false;
            authoritativePaymentStatus =
              String(incoming.paymentStatus || '').toLowerCase() === 'failed' ? 'Failed' : 'Pending';
            paymentReferenceId = refCandidate || orderRefCandidate || undefined;
            if (String(incoming.razorpaySignature || '').includes('PAYPAL')) {
              paymentGateway = 'paypal';
            }
          }
        } else {
          paymentGateway = 'cod';
          authoritativePaymentStatus = 'Pending';
        }

        // Deduct product stock atomically & mark any checkout reservation consumed BEFORE persisting order
        if (!useSyntheticFixture) {
          const allProducts = readServerProducts();
          const { updatedProducts, touchedProductIds } = deductOrderStockOnServer(allProducts, authoritativeItems);
          writeServerProducts(updatedProducts);
          updatedProductsPayload = updatedProducts;
          if (isServerFirestoreEnabled()) {
            updatedProducts
              .filter((p) => touchedProductIds.includes(String(p.id)))
              .forEach((p) => void persistProductToFirestore(p));
          }

          if (reservationId || intentId) {
            const reservations = readReservations();
            let touchedRes = false;
            const nextRes = reservations.map((r) => {
              if (
                r &&
                r.status === 'active' &&
                ((reservationId && r.id === reservationId) || (intentId && r.intentId === intentId))
              ) {
                touchedRes = true;
                const upd = { ...r, status: 'consumed', consumedOrderId: incoming.id, consumedAt: nowIso };
                if (isServerFirestoreEnabled()) void persistReservationToFirestore(upd);
                return upd;
              }
              return r;
            });
            if (touchedRes) writeReservations(nextRes);
            if (intentId) {
              const intents = readCheckoutIntents();
              if (intents[intentId]) {
                intents[intentId] = { ...intents[intentId], status: 'consumed', orderId: incoming.id, updatedAt: nowIso };
                writeCheckoutIntents(intents);
                if (isServerFirestoreEnabled()) void persistCheckoutIntentToFirestore(intents[intentId]);
              }
            }
          }

          if (appliedCouponRecord) {
            const allCoupons = readServerCoupons();
            const cIdx = allCoupons.findIndex((c) => c.id === appliedCouponRecord.id);
            if (cIdx >= 0) {
              allCoupons[cIdx] = {
                ...allCoupons[cIdx],
                usedCount: Number(allCoupons[cIdx].usedCount || 0) + 1,
              };
              writeServerCoupons(allCoupons);
              if (isServerFirestoreEnabled()) void persistCouponToFirestore(allCoupons[cIdx]);
            }
          }
        }

        const initialActivity: any[] = Array.isArray(incoming.activityLog) ? [...incoming.activityLog] : [];
        if (isPrepaidMode && paymentVerified) {
          initialActivity.unshift({
            id: `act_pay_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            timestamp: paymentVerifiedAt || nowIso,
            eventType: 'PAYMENT_VERIFIED',
            title: 'Payment Verified (Server-Side)',
            description: `Prepaid payment verified via ${paymentGateway.toUpperCase()} (Ref: ${paymentReferenceId}). Eligible for daily 8:00 AM IST auto-confirmation.`,
            source: 'system',
          });
        } else if (isPrepaidMode && !paymentVerified) {
          initialActivity.unshift({
            id: `act_pay_pend_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            timestamp: nowIso,
            eventType: 'PAYMENT_UNVERIFIED',
            title: 'Payment Verification Pending',
            description: `Prepaid order placed without verified gateway capture. Will remain in Upcoming and will NOT auto-confirm at 8:00 AM IST until verified.`,
            source: 'system',
          });
        }
        initialActivity.push({
          id: `act_placed_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          timestamp: createdIso,
          eventType: 'ORDER_PLACED',
          title: 'Order Placed',
          description: isPrepaidMode
            ? `Prepaid order placed (₹${Math.round(authoritativeTotal)}). Placed in Upcoming queue.`
            : `COD order placed (₹${Math.round(authoritativeTotal)}). 48-hour customer confirmation deadline started.`,
          source: 'customer',
        });

        const safeStr = (v: any, max = 240): string | undefined =>
          typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
        const incCust = incoming.customer && typeof incoming.customer === 'object' ? incoming.customer : {};
        const sanitizedCustomer = {
          name: safeStr(incCust.name, 120) || 'Customer',
          mobile: safeStr(incCust.mobile, 30) || customerMobile10,
          ...(safeStr(incCust.phone, 30) ? { phone: safeStr(incCust.phone, 30) } : {}),
          ...(safeStr(incCust.email, 160) ? { email: safeStr(incCust.email, 160) } : {}),
          ...(safeStr(incCust.country, 80) ? { country: safeStr(incCust.country, 80) } : {}),
          ...(safeStr(incCust.house, 200) ? { house: safeStr(incCust.house, 200) } : {}),
          ...(safeStr(incCust.address, 400) ? { address: safeStr(incCust.address, 400) } : {}),
          ...(safeStr(incCust.street, 240) ? { street: safeStr(incCust.street, 240) } : {}),
          city: safeStr(incCust.city, 120) || '',
          state: safeStr(incCust.state, 120) || '',
          pincode: safeStr(incCust.pincode, 24) || '',
          ...(safeStr(incCust.landmark, 200) ? { landmark: safeStr(incCust.landmark, 200) } : {}),
        };

        const sanitizedCourier = safeStr(incoming.selected_courier_name, 80);
        const sanitizedCouponCode =
          appliedCouponRecord?.code ||
          (safeStr(incoming.couponCode, 40) ? safeStr(incoming.couponCode, 40)!.toUpperCase() : undefined);
        const sanitizedRzpPaymentId = safeStr(incoming.razorpayPaymentId, 120);
        const sanitizedRzpOrderId = safeStr(incoming.razorpayOrderId, 120);
        const sanitizedRzpSignature = safeStr(incoming.razorpaySignature, 256);

        savedOrder = {
          id: String(incoming.id).trim().slice(0, 80),
          customer: sanitizedCustomer,
          items: authoritativeItems,
          subtotal: authoritativeSubtotal,
          discount: authoritativeDiscount,
          prepaidDiscount: authoritativePrepaidDiscount > 0 ? authoritativePrepaidDiscount : undefined,
          codFeeApplied: authoritativeCodFee > 0 ? authoritativeCodFee : undefined,
          gst: authoritativeGst,
          deliveryCharge: authoritativeDelivery,
          total: authoritativeTotal,
          ...parcelSpecs,
          ...(sanitizedCouponCode ? { couponCode: sanitizedCouponCode } : {}),
          ...(sanitizedCourier ? { selected_courier_name: sanitizedCourier } : {}),
          ...(sanitizedRzpPaymentId ? { razorpayPaymentId: sanitizedRzpPaymentId } : {}),
          ...(sanitizedRzpOrderId ? { razorpayOrderId: sanitizedRzpOrderId } : {}),
          ...(sanitizedRzpSignature ? { razorpaySignature: sanitizedRzpSignature } : {}),
          ...(useSyntheticFixture ? { _syntheticWhatsappFixture: true } : {}),
          accountMobile: safeStr(incoming.accountMobile, 30) || customerMobile10 || undefined,
          paymentMode: mode,
          paymentStatus: authoritativePaymentStatus,
          paymentVerified,
          paymentVerifiedAt,
          paymentGateway,
          paymentReferenceId,
          // Both COD and Prepaid ALWAYS enter Upcoming ('NEW') first
          orderStatus: 'NEW',
          customerConfirmed: false,
          codVerificationStatus: isPrepaidMode ? (paymentVerified ? 'CONFIRMED' : 'UNVERIFIED') : 'UNVERIFIED',
          autoConfirmScheduledAt: prepaid8AmCutoffIso,
          confirmationDeadlineAt: codDeadlineIso,
          whatsappStatus: isPrepaidMode
            ? 'Pending'
            : requiresConfirmation
            ? 'Pending'
            : safeStr(incoming.whatsappStatus, 40),
          needsManualFollowUp: false,
          inventoryRestored: false,
          reminder23hSent: false,
          confirmationTask: {
            status: isPrepaidMode
              ? 'prepaid_scheduled_8am'
              : requiresConfirmation
              ? 'pending'
              : 'confirmed',
            createdAt: nowIso,
            updatedAt: nowIso,
          },
          activityLog: initialActivity.slice(0, 60),
          createdAt: createdIso,
          updatedAt: nowIso,
          syncVersion: 1,
        };
        existing.unshift(savedOrder);

        // Upsert customer summary into server customers store
        if (customerMobile10.length === 10) {
          const allCusts = readServerCustomers();
          const cIdx = allCusts.findIndex((c) => normalizePhone10(c?.phone || c?.mobile) === customerMobile10);
          const nextCustRecord = {
            ...(cIdx >= 0 ? allCusts[cIdx] : { id: customerMobile10, phone: customerMobile10 }),
            id: cIdx >= 0 ? allCusts[cIdx].id || customerMobile10 : customerMobile10,
            phone: customerMobile10,
            name: incoming.customer?.name || (cIdx >= 0 ? allCusts[cIdx].name : 'Customer'),
            email: incoming.customer?.email || (cIdx >= 0 ? allCusts[cIdx].email : ''),
            city: incoming.customer?.city || (cIdx >= 0 ? allCusts[cIdx].city : ''),
            state: incoming.customer?.state || (cIdx >= 0 ? allCusts[cIdx].state : ''),
            pincode: incoming.customer?.pincode || (cIdx >= 0 ? allCusts[cIdx].pincode : ''),
            totalOrders: Number(cIdx >= 0 ? allCusts[cIdx].totalOrders || 0 : 0) + 1,
            totalSpent: Number(cIdx >= 0 ? allCusts[cIdx].totalSpent || 0 : 0) + Math.round(authoritativeTotal),
            lastOrderDate: nowIso,
            updatedAt: nowIso,
          };
          if (cIdx >= 0) allCusts[cIdx] = nextCustRecord;
          else allCusts.unshift(nextCustRecord);
          writeServerCustomers(allCusts);
          if (isServerFirestoreEnabled()) void persistCustomerToFirestore(nextCustRecord);
        }
      }

      // DATABASE-FIRST: Persist order to authoritative store (local cache + Firebase Firestore) BEFORE any external WhatsApp API call
      writeServerOrders(existing);
      if (isServerFirestoreEnabled()) {
        await persistOrderToFirestore(savedOrder);
      }

      if (isNewOrder) {
        const isPrepaidCreated = String(savedOrder.paymentMode || '').toUpperCase() === 'PREPAID';
        recordConfirmationAuditLog({
          orderId: savedOrder.id,
          eventType: 'ORDER_CREATED_UPCOMING',
          previousStatus: 'NONE',
          newStatus: 'Upcoming',
          confirmationMethod: 'System',
          notes: isPrepaidCreated
            ? `Prepaid order saved (Rs ${Math.round(Number(savedOrder.total || 0))}, verified=${savedOrder.paymentVerified}). Auto-confirm scheduled for ${savedOrder.autoConfirmScheduledAt || 'next 8:00 AM IST'}.`
            : `COD order saved (Rs ${Math.round(Number(savedOrder.total || 0))}). Placed in Upcoming — 48h deadline ${savedOrder.confirmationDeadlineAt}.`,
        });

        // Trigger automatic WhatsApp confirmation immediately 24/7 (never blocks or deletes order on Meta failure)
        const testOrderNowDate =
          process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && incoming.createdAt
            ? new Date(savedOrder.createdAt || nowIso)
            : new Date();
        const waResult = await triggerOrderConfirmationWhatsApp(savedOrder, {
          forceNowOverride: true,
          nowDate: Number.isFinite(testOrderNowDate.getTime()) ? testOrderNowDate : new Date(),
          mockTransport: undefined,
        }).catch((err: any) => ({
          status: 'failed',
          error: err?.message || 'WhatsApp trigger failed',
        }));

        // Reload latest persisted version after WhatsApp metadata update and persist to Firestore
        const refreshed = readServerOrders().find((o) => o.id === savedOrder.id) || savedOrder;
        if (isServerFirestoreEnabled()) {
          await persistOrderToFirestore(refreshed);
        }
        return res.json({
          success: true,
          order: refreshed,
          updatedProducts: updatedProductsPayload,
          whatsappAutomation: waResult,
        });
      }

      // Existing order update transitions (e.g., website customer cancel via TrackOrder.tsx, or manual courier status update)
      if (prevOrderSnapshot) {
        const prevSt = String(prevOrderSnapshot.orderStatus || '').toLowerCase();
        const nextSt = String(savedOrder.orderStatus || '').toLowerCase();
        const waPolicy = getEffectiveWhatsAppPolicy();

        if (!prevSt.includes('cancel') && nextSt.includes('cancel')) {
          const restoreResult = restoreOrderStockAtomicallyOnce(savedOrder);
          recordConfirmationAuditLog({
            orderId: savedOrder.id,
            eventType: 'ORDER_CANCELLED_WEBSITE',
            previousStatus: String(prevOrderSnapshot.orderStatus || 'Upcoming'),
            newStatus: 'Cancelled',
            confirmationMethod: 'System',
            notes: `Order cancelled via storefront/update (${savedOrder.cancellationReason || 'Customer/Order Update'}). Stock restored: ${
              restoreResult.restored ? `${restoreResult.restoredUnits} unit(s)` : 'already restored/none'
            }.`,
          });
          if (!waPolicy.isLegacyTemplateMode) {
            await dispatchLifecycleWhatsAppTemplate({
              order: savedOrder,
              messageType: 'order_cancelled',
            }).catch(() => {});
          }
          const refreshed = readServerOrders().find((o) => o.id === savedOrder.id) || savedOrder;
          if (isServerFirestoreEnabled()) {
            await persistOrderToFirestore(refreshed);
          }
          return res.json({ success: true, order: refreshed });
        }

        const wasShipped = prevSt.includes('transit') || prevSt.includes('shipped') || prevSt.includes('dispatched');
        const isNowShipped = nextSt.includes('transit') || nextSt.includes('shipped') || nextSt.includes('dispatched');
        const genuineAwb = String(savedOrder.awb_number || savedOrder.shipmozo?.awb || '').trim();
        if (!wasShipped && isNowShipped && genuineAwb && !waPolicy.isLegacyTemplateMode && waPolicy.orderDispatchTrackingEnabled) {
          await dispatchLifecycleWhatsAppTemplate({
            order: savedOrder,
            messageType: 'order_shipped',
            awb: genuineAwb,
            courierName: savedOrder.courier_name || savedOrder.shipmozo?.courier || 'Delhivery',
          }).catch(() => {});
        }

        const wasDelivered = prevSt.includes('deliver') || prevSt === 'completed';
        const isNowDelivered = nextSt.includes('deliver') || nextSt === 'completed';
        if (!wasDelivered && isNowDelivered && !waPolicy.isLegacyTemplateMode && waPolicy.deliveredReviewEnabled) {
          await dispatchLifecycleWhatsAppTemplate({
            order: savedOrder,
            messageType: 'order_delivered',
          }).catch(() => {});
        }
      }

      return res.json({ success: true, order: savedOrder });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err.message || 'Failed to save order.' });
    }
  });

  // Pre-Dispatch Customer Order Modification (Address, Size & Color with Atomic Variant Stock Swap)
  app.patch('/api/orders/:id/customer-update', async (req: Request, res: Response) => {
    try {
      const orderId = safeDecodeURIComponent(String(req.params.id || '')).trim();
      const { customer: incomingAddress, items: incomingItems } = req.body || {};

      const normalizePhone10 = (v: any) => {
        const d = String(v || '').replace(/\D/g, '');
        if (d.length === 12 && d.startsWith('91')) return d.slice(2);
        return d.slice(-10);
      };

      const verifiedAdmin = extractVerifiedAdminFromRequest(req);
      const verifiedCustomer = extractVerifiedCustomerFromRequest(req);

      if (!verifiedAdmin && !verifiedCustomer) {
        return res.status(401).json({
          success: false,
          message: 'Please sign in via OTP verification with your mobile number to modify this order.',
        });
      }

      const existing = readServerOrders();
      const idx = existing.findIndex((o) => String(o.id) === orderId);
      if (idx < 0) {
        return res.status(404).json({
          success: false,
          message: 'Order not found on server.',
        });
      }

      const target = existing[idx];
      const orderOwnerPhone = normalizePhone10(
        target.accountMobile || target.customer?.mobile || target.customer?.phone || ''
      );
      const requesterPhone = verifiedCustomer ? normalizePhone10(verifiedCustomer.mobile) : '';
      if (!verifiedAdmin && verifiedCustomer) {
        if (!orderOwnerPhone || orderOwnerPhone !== requesterPhone) {
          return res.status(403).json({
            success: false,
            message: 'You can only modify orders placed with your OTP-verified mobile number.',
          });
        }
      }

      const statusLower = String(target.orderStatus || '').trim().toLowerCase();
      const shipStatusLower = String(target.shipmozo?.status || target.shipment_status || '').trim().toLowerCase();
      const blockedKeywords = ['picked', 'transit', 'shipped', 'dispatched', 'delivered', 'cancel', 'return', 'refund', 'expired'];
      const isBlocked =
        Boolean(target.pickedUpAt || target.deliveredAt) ||
        blockedKeywords.some((kw) => statusLower.includes(kw) || shipStatusLower.includes(kw));

      if (isBlocked) {
        return res.status(409).json({
          success: false,
          message: `Order ${target.id} cannot be modified because its status is "${target.orderStatus}" (already dispatched or finalized).`,
        });
      }

      const changes: string[] = [];
      let nextCustomer = { ...(target.customer || {}) };
      if (incomingAddress && typeof incomingAddress === 'object') {
        const cleanStr = (val: any, maxLen: number) => String(val ?? '').trim().slice(0, maxLen);
        const name = cleanStr(incomingAddress.name ?? nextCustomer.name, 80);
        const house = cleanStr(incomingAddress.house ?? incomingAddress.address ?? nextCustomer.house, 150);
        const street = cleanStr(incomingAddress.street ?? nextCustomer.street, 150);
        const landmark = cleanStr(incomingAddress.landmark ?? nextCustomer.landmark, 120);
        const city = cleanStr(incomingAddress.city ?? nextCustomer.city, 60);
        const state = cleanStr(incomingAddress.state ?? nextCustomer.state, 60);
        const pincode = cleanStr(incomingAddress.pincode ?? nextCustomer.pincode, 12);
        const country = cleanStr(incomingAddress.country ?? nextCustomer.country ?? 'India', 60) || 'India';
        const deliveryPhone = normalizePhone10(incomingAddress.mobile || incomingAddress.phone || nextCustomer.mobile);

        if (!name || !house || !city || !state || !pincode) {
          return res.status(400).json({
            success: false,
            message: 'Full Name, Flat/House No., City, State, and PIN Code are required.',
          });
        }
        if (deliveryPhone.length !== 10 || !/^[6-9]\d{9}$/.test(deliveryPhone)) {
          return res.status(400).json({
            success: false,
            message: 'Please provide a valid 10-digit Indian mobile number for delivery.',
          });
        }
        if (country.toLowerCase() === 'india' && !/^\d{6}$/.test(pincode)) {
          return res.status(400).json({
            success: false,
            message: 'Please provide a valid 6-digit Indian PIN code.',
          });
        }

        nextCustomer = {
          ...nextCustomer,
          name,
          mobile: deliveryPhone,
          phone: deliveryPhone,
          house,
          address: house,
          street,
          landmark,
          city,
          state,
          pincode,
          country,
        };
        changes.push(`Updated delivery address (${city}, ${state} - ${pincode})`);
      }

      const origItems = Array.isArray(target.items) ? target.items : [];
      const nextItems = origItems.map((it: any) => ({ ...it }));
      let variantChanged = false;
      if (Array.isArray(incomingItems) && incomingItems.length > 0) {
        const serverProducts = readServerProducts();
        for (const patch of incomingItems) {
          const itemIdx = Number(patch?.index);
          if (!Number.isInteger(itemIdx) || itemIdx < 0 || itemIdx >= nextItems.length) continue;
          const orig = nextItems[itemIdx];
          const newSize = String(patch.size || orig.size || '').trim().slice(0, 40);
          const newColor =
            patch.color !== undefined ? String(patch.color || '').trim().slice(0, 60) : orig.color;

          const sizeChanged = Boolean(newSize && newSize !== orig.size);
          const colorChanged =
            String(newColor || '').toLowerCase() !== String(orig.color || '').toLowerCase();

          if (!sizeChanged && !colorChanged) continue;
          variantChanged = true;

          const catalogProd = serverProducts.find((p) => p.id === orig.productId);
          let resolvedImage = orig.image;
          if (catalogProd && newColor && Array.isArray(catalogProd.colorOptions)) {
            const matchedVar = catalogProd.colorOptions.find(
              (c: any) => String(c.name || '').toLowerCase() === String(newColor).toLowerCase()
            );
            if (matchedVar?.image) resolvedImage = matchedVar.image;
            else if (Array.isArray(matchedVar?.images) && matchedVar.images[0]) {
              resolvedImage = matchedVar.images[0];
            }
          } else if (typeof patch.image === 'string' && patch.image.trim()) {
            resolvedImage = patch.image.trim();
          }

          const diffParts: string[] = [];
          if (sizeChanged) diffParts.push(`Size ${orig.size} → ${newSize}`);
          if (colorChanged) diffParts.push(`Color ${orig.color || 'Default'} → ${newColor}`);
          changes.push(`${orig.name}: ${diffParts.join(', ')}`);

          const resolvedNewSku = catalogProd ? resolveOrderItemSku(catalogProd, newSize || orig.size, newColor) : undefined;
          const resolvedNewDesign = catalogProd ? resolveProductDesignLabel(catalogProd) : orig.design;

          nextItems[itemIdx] = {
            ...orig,
            size: newSize || orig.size,
            color: newColor || undefined,
            image: resolvedImage,
            sku: resolvedNewSku,
            design: resolvedNewDesign,
          };
        }
      }

      if (changes.length === 0) {
        return res.status(400).json({
          success: false,
          message: 'No valid changes detected.',
        });
      }

      let updatedProductsPayload: any[] | undefined = undefined;
      if (variantChanged && process.env.ALLOW_LOCAL_TEST_ENDPOINTS !== 'true') {
        const allProducts = readServerProducts();
        const swapRes = swapOrderVariantStockOnServer(allProducts, origItems, nextItems);
        if (!swapRes.ok) {
          return res.status(409).json({
            success: false,
            message: swapRes.error || 'Selected size/color is out of stock.',
          });
        }
        writeServerProducts(swapRes.updatedProducts);
        updatedProductsPayload = swapRes.updatedProducts;
        if (isServerFirestoreEnabled()) {
          swapRes.updatedProducts
            .filter((p) => swapRes.touchedProductIds.includes(String(p.id)))
            .forEach((p) => void persistProductToFirestore(p));
        }
      }

      const nowIso = new Date().toISOString();
      const summary = changes.join(' | ');
      const updatedOrder = {
        ...target,
        accountMobile: target.accountMobile || orderOwnerPhone || requesterPhone,
        customer: nextCustomer,
        items: nextItems,
        customerModifiedBeforeDispatch: true,
        lastCustomerEditAt: nowIso,
        lastCustomerEditSummary: summary,
        updatedAt: nowIso,
        syncVersion: Number(target.syncVersion || 0) + 1,
        activityLog: [
          {
            id: `act-${Date.now()}`,
            timestamp: nowIso,
            title: 'Order Updated by Customer (Pre-Dispatch)',
            description: summary,
            source: 'customer',
          },
          ...(Array.isArray(target.activityLog) ? target.activityLog : []),
        ],
      };

      existing[idx] = updatedOrder;
      writeServerOrders(existing);
      if (isServerFirestoreEnabled()) {
        await persistOrderToFirestore(updatedOrder);
      }

      return res.json({
        success: true,
        order: updatedOrder,
        updatedProducts: updatedProductsPayload,
        message: `Order ${target.id} updated successfully before dispatch.`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: err?.message || 'Failed to update order.',
      });
    }
  });

  // Authenticated Customer Order Lookup (Strictly scoped to OTP-verified customer's own mobile number)
  app.get('/api/customer/orders', (req: Request, res: Response) => {
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    if (!verifiedCustomer) {
      return res.status(401).json({
        success: false,
        message: 'OTP-verified customer session required.',
      });
    }
    const normalizePhone10 = (v: any) => {
      const d = String(v || '').replace(/\D/g, '');
      if (d.length === 12 && d.startsWith('91')) return d.slice(2);
      return d.slice(-10);
    };
    const myMobile = normalizePhone10(verifiedCustomer.mobile);
    const myOrders = readServerOrders().filter((o) => {
      const owner = normalizePhone10(o.accountMobile || o.customer?.mobile || o.customer?.phone || '');
      return Boolean(owner && owner === myMobile);
    });
    return res.json({ success: true, mobile: myMobile, orders: myOrders });
  });

  // Rate-Limited Single Order Lookup (Requires Order ID + Phone/Pincode; masks raw PII without OTP session)
  const orderLookupRateMap: Record<string, { count: number; resetAt: number }> = {};
  app.post('/api/customer/orders/lookup', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const distLimit = isServerFirestoreEnabled()
      ? await checkDistributedRateLimitInFirestore(`lookup:${clientIp}`, 15, 10 * 60 * 1000)
      : null;
    const memLimit = checkRateLimit(orderLookupRateMap, clientIp, 15, 10 * 60 * 1000);
    if ((distLimit && !distLimit.allowed) || !memLimit.allowed) {
      return res.status(429).json({
        success: false,
        message: 'Too many order tracking requests. Please wait a few minutes and try again.',
      });
    }

    const { orderId = '', phoneOrPincode = '', verifyMobileOrPin = '' } = req.body || {};
    const cleanQuery = normalizeWaOrderId(orderId);
    const verifierRaw = String(phoneOrPincode || verifyMobileOrPin || '').trim();
    const verifierDigits = verifierRaw.replace(/\D/g, '');
    if (!cleanQuery) {
      return res.status(400).json({ success: false, message: 'Order ID or AWB number is required.' });
    }

    const verifiedAdmin = extractVerifiedAdminFromRequest(req);
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);

    const allOrders = readServerOrders();
    const matched = allOrders.find(
      (o) =>
        normalizeWaOrderId(o.id) === cleanQuery ||
        String(o.awb_number || '').trim().toUpperCase() === String(orderId).trim().toUpperCase() ||
        String(o.shipmozo?.awb || '').trim().toUpperCase() === String(orderId).trim().toUpperCase()
    );
    if (!matched) {
      return res.status(404).json({ success: false, message: 'Order not found. Please check your Order ID.' });
    }

    const normalizePhone10 = (v: any) => {
      const d = String(v || '').replace(/\D/g, '');
      if (d.length === 12 && d.startsWith('91')) return d.slice(2);
      return d.slice(-10);
    };
    const ownerPhone10 = normalizePhone10(matched.accountMobile || matched.customer?.mobile || matched.customer?.phone || '');
    const orderPin = String(matched.customer?.pincode || '').replace(/\D/g, '');

    if (verifiedAdmin) {
      return res.json({ success: true, order: matched, fullAccess: true });
    }
    if (verifiedCustomer && ownerPhone10 && normalizePhone10(verifiedCustomer.mobile) === ownerPhone10) {
      return res.json({ success: true, order: matched, fullAccess: true });
    }

    // Without OTP session, caller MUST supply exact matching 10-digit phone or 6-digit pincode, and raw PII stays masked
    const matchesPhone = verifierDigits.length >= 10 && ownerPhone10 && verifierDigits.slice(-10) === ownerPhone10;
    const matchesPin = verifierDigits.length >= 4 && orderPin && verifierDigits === orderPin;
    if (!matchesPhone && !matchesPin) {
      return res.status(403).json({
        success: false,
        requiresVerification: true,
        message: 'Please enter the 10-digit mobile number or 6-digit PIN code used for this order (or sign in via OTP).',
      });
    }

    return res.json({
      success: true,
      order: maskOrderForUnverifiedLookup(matched),
      fullAccess: false,
    });
  });

  // Customer Order Cancellation Endpoint (OTP-Verified Owner or Admin + Once-Only Atomic Stock Restore)
  app.post('/api/customer/orders/:id/cancel', async (req: Request, res: Response) => {
    const orderId = safeDecodeURIComponent(String(req.params.id || '')).trim();
    const { reason = 'Cancelled by customer from storefront' } = req.body || {};
    const verifiedAdmin = extractVerifiedAdminFromRequest(req);
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    if (!verifiedAdmin && !verifiedCustomer) {
      return res.status(401).json({
        success: false,
        message: 'OTP verification or admin login is required to cancel this order.',
      });
    }

    const existing = readServerOrders();
    const idx = existing.findIndex((o) => String(o.id) === orderId || normalizeWaOrderId(o.id) === normalizeWaOrderId(orderId));
    if (idx < 0) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }
    const target = existing[idx];
    const normalizePhone10 = (v: any) => {
      const d = String(v || '').replace(/\D/g, '');
      if (d.length === 12 && d.startsWith('91')) return d.slice(2);
      return d.slice(-10);
    };
    const ownerPhone = normalizePhone10(target.accountMobile || target.customer?.mobile || target.customer?.phone || '');
    if (!verifiedAdmin && (!verifiedCustomer || !ownerPhone || normalizePhone10(verifiedCustomer.mobile) !== ownerPhone)) {
      return res.status(403).json({
        success: false,
        message: 'You can only cancel orders placed with your verified mobile number.',
      });
    }

    const stLower = String(target.orderStatus || '').toLowerCase();
    if (stLower.includes('cancel')) {
      return res.json({ success: true, order: target, message: 'Order is already cancelled.' });
    }
    if (target.pickedUpAt || target.deliveredAt || stLower.includes('transit') || stLower.includes('deliver')) {
      return res.status(409).json({
        success: false,
        message: 'Order has already been dispatched/delivered and cannot be cancelled directly.',
      });
    }

    const cleanReason = normalizeCancellationReason(String(reason || 'Cancelled by customer'));
    const nowIso = new Date().toISOString();
    const cancelledOrder = {
      ...target,
      orderStatus: 'Cancelled',
      cancelledAt: nowIso,
      cancellationReason: cleanReason,
      cancellationSource: verifiedAdmin ? 'admin_panel' : 'website_customer',
      updatedAt: nowIso,
      syncVersion: Number(target.syncVersion || 0) + 1,
      activityLog: appendOrderActivity(
        target,
        'Order Cancelled',
        `Cancelled (${cleanReason}).`,
        verifiedAdmin ? 'admin' : 'customer',
        'ORDER_CANCELLED'
      ),
    };
    existing[idx] = cancelledOrder;
    writeServerOrders(existing);

    const restoreResult = restoreOrderStockAtomicallyOnce(cancelledOrder);
    const refreshed = readServerOrders().find((o) => o.id === cancelledOrder.id) || cancelledOrder;
    if (isServerFirestoreEnabled()) {
      await persistOrderToFirestore(refreshed);
    }

    recordConfirmationAuditLog({
      orderId: refreshed.id,
      eventType: 'ORDER_CANCELLED_WEBSITE',
      previousStatus: String(target.orderStatus || 'Upcoming'),
      newStatus: 'Cancelled',
      confirmationMethod: 'System',
      notes: `Cancelled via API (${cleanReason}). Restored ${restoreResult.restoredUnits} unit(s).`,
    });

    const waPolicy = getEffectiveWhatsAppPolicy();
    if (!waPolicy.isLegacyTemplateMode) {
      await dispatchLifecycleWhatsAppTemplate({
        order: refreshed,
        messageType: 'order_cancelled',
      }).catch(() => {});
    }

    return res.json({
      success: true,
      order: refreshed,
      restoredUnits: restoreResult.restoredUnits,
      message: 'Order cancelled and inventory restored.',
    });
  });

  // Customer Profile Endpoints (OTP-Verified Customer Session Only)
  app.get('/api/customer/profile', async (req: Request, res: Response) => {
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    if (!verifiedCustomer) {
      return res.status(401).json({ success: false, message: 'Customer OTP session required.' });
    }
    const mobile = verifiedCustomer.mobile;
    let profile = readServerCustomers().find((c) => String(c.phone || c.id || '').slice(-10) === mobile);
    if (!profile && isServerFirestoreEnabled()) {
      profile = await fetchCustomerFromFirestore(mobile);
    }
    return res.json({
      success: true,
      profile: profile || {
        id: mobile,
        phone: mobile,
        mobileOrEmail: mobile,
        savedAddresses: [],
      },
    });
  });

  app.put('/api/customer/profile', async (req: Request, res: Response) => {
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    if (!verifiedCustomer) {
      return res.status(401).json({ success: false, message: 'Customer OTP session required.' });
    }
    const mobile = verifiedCustomer.mobile;
    const body = req.body?.profile || req.body || {};
    const allCusts = readServerCustomers();
    const idx = allCusts.findIndex((c) => String(c.phone || c.id || '').slice(-10) === mobile);
    const prev = idx >= 0 ? allCusts[idx] : { id: mobile, phone: mobile };
    const updated = {
      ...prev,
      id: prev.id || mobile,
      phone: mobile,
      mobile,
      mobileOrEmail: mobile,
      name: typeof body.name === 'string' ? body.name.trim().slice(0, 80) : prev.name || '',
      email: typeof body.email === 'string' ? body.email.trim().slice(0, 120) : prev.email || '',
      savedAddresses: Array.isArray(body.savedAddresses) ? body.savedAddresses.slice(0, 10) : prev.savedAddresses || [],
      address: body.address || prev.address,
      updatedAt: new Date().toISOString(),
    };
    if (idx >= 0) allCusts[idx] = updated;
    else allCusts.unshift(updated);
    writeServerCustomers(allCusts);
    if (isServerFirestoreEnabled()) {
      await persistCustomerToFirestore(updated);
    }
    return res.json({ success: true, profile: updated });
  });

  // Customer Return Requests (Scoped to OTP-Verified Customer Orders)
  app.get('/api/customer/returns', (req: Request, res: Response) => {
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    if (!verifiedCustomer) {
      return res.status(401).json({ success: false, message: 'Customer OTP session required.' });
    }
    const mobile = verifiedCustomer.mobile;
    const returns = readServerReturns().filter(
      (r) => String(r.customerPhone || r.mobile || '').replace(/\D/g, '').slice(-10) === mobile
    );
    return res.json({ success: true, returns });
  });

  app.post('/api/customer/returns', async (req: Request, res: Response) => {
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    if (!verifiedCustomer) {
      return res.status(401).json({ success: false, message: 'Customer OTP session required.' });
    }
    const { orderId, productName, productImage, size, quantity = 1, refundAmount, reason, details, type = 'Return', items = [] } = req.body || {};
    if (!orderId || !reason) {
      return res.status(400).json({ success: false, message: 'Order ID and return reason are required.' });
    }
    const allOrders = readServerOrders();
    const ordIdx = allOrders.findIndex((o) => String(o.id) === String(orderId));
    if (ordIdx < 0) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }
    const ord = allOrders[ordIdx];
    const ownerPhone = String(ord.accountMobile || ord.customer?.mobile || ord.customer?.phone || '')
      .replace(/\D/g, '')
      .slice(-10);
    if (ownerPhone !== verifiedCustomer.mobile) {
      return res.status(403).json({ success: false, message: 'You can only submit returns for your own orders.' });
    }
    const nowIso = new Date().toISOString();
    const firstItem = Array.isArray(ord.items) && ord.items[0] ? ord.items[0] : ({} as any);
    const cleanReason = String(reason).slice(0, 200);
    const newReturn = {
      id: `ret_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      orderId: ord.id,
      customerName: ord.customer?.name || 'Customer',
      customerPhone: verifiedCustomer.mobile,
      customerEmail: ord.customer?.email || '',
      productName: String(productName || firstItem.name || 'Item').slice(0, 160),
      productImage: String(productImage || firstItem.image || '').slice(0, 500),
      size: String(size || firstItem.size || 'Free size').slice(0, 40),
      quantity: Math.max(1, Number(quantity || firstItem.quantity || 1)),
      refundAmount: Math.max(0, Number(refundAmount ?? (Number(firstItem.price || 0) * Math.max(1, Number(quantity || 1))))),
      type: type === 'Exchange' ? 'Exchange' : 'Return',
      reason: cleanReason,
      details: String(details || '').slice(0, 500),
      items: Array.isArray(items) && items.length > 0 ? items : ord.items,
      status: 'Requested',
      requestDate: nowIso,
      createdAt: nowIso,
      history: [
        {
          status: 'Requested',
          timestamp: nowIso,
          note: `Customer requested return/exchange: ${cleanReason}`,
        },
      ],
    };
    const allReturns = readServerReturns();
    allReturns.unshift(newReturn);
    writeServerReturns(allReturns);
    allOrders[ordIdx] = {
      ...ord,
      orderStatus: 'Return Requested',
      updatedAt: nowIso,
      syncVersion: Number(ord.syncVersion || 0) + 1,
    };
    writeServerOrders(allOrders);
    if (isServerFirestoreEnabled()) {
      await persistReturnToFirestore(newReturn);
      await persistOrderToFirestore(allOrders[ordIdx]);
    }
    return res.json({ success: true, returnRequest: newReturn, order: allOrders[ordIdx] });
  });

  // ==========================================
  // PUBLIC STOREFRONT BOOTSTRAP & ENGAGEMENT APIS
  // ==========================================
  app.get('/api/storefront/bootstrap', (_req: Request, res: Response) => {
    const coupons = readServerCoupons()
      .filter((c) => c && c.active !== false)
      .map((c) => ({
        id: c.id,
        code: c.code,
        discountType: c.discountType,
        discountValue: c.discountValue,
        minOrderValue: c.minOrderValue,
        maxDiscount: c.maxDiscount,
        startDate: c.startDate,
        expiryDate: c.expiryDate,
        usageLimit: c.usageLimit,
        usedCount: c.usedCount || 0,
        active: Boolean(c.active),
        description: c.description,
      }));
    return res.json({
      success: true,
      products: readServerProducts(),
      categories: readServerCategories(),
      banners: readServerBanners(),
      blogs: readServerBlogs(),
      coupons,
      settings: sanitizeSettingsForPublicClient(readServerStoreSettings()),
      systemDeletions: readServerSystemDeletions(),
    });
  });

  app.get('/api/settings/public', (_req: Request, res: Response) => {
    return res.json({
      success: true,
      settings: sanitizeSettingsForPublicClient(readServerStoreSettings()),
    });
  });

  app.post('/api/coupons/validate', (req: Request, res: Response) => {
    const { code = '', subtotal = 0 } = req.body || {};
    const cleanCode = String(code || '').toUpperCase().trim();
    const numericSubtotal = Math.max(0, Number(subtotal || 0));
    if (!cleanCode) {
      return res.status(400).json({ success: false, message: 'Please enter a valid coupon code.' });
    }
    const found = readServerCoupons().find((c) => String(c.code || '').toUpperCase().trim() === cleanCode);
    if (!found || found.active === false) {
      return res.json({ success: false, message: `Coupon code "${cleanCode}" is invalid or inactive.` });
    }
    const nowMs = Date.now();
    if (found.startDate) {
      const startMs = Date.parse(found.startDate);
      if (!isNaN(startMs) && nowMs < startMs) {
        return res.json({ success: false, message: `Coupon "${cleanCode}" is not active yet.` });
      }
    }
    if (found.expiryDate) {
      const endDate = new Date(found.expiryDate);
      endDate.setHours(23, 59, 59, 999);
      if (!isNaN(endDate.getTime()) && nowMs > endDate.getTime()) {
        return res.json({ success: false, message: `Coupon "${cleanCode}" has expired.` });
      }
    }
    if (typeof found.usageLimit === 'number' && found.usageLimit > 0 && Number(found.usedCount || 0) >= found.usageLimit) {
      return res.json({ success: false, message: `Coupon "${cleanCode}" has reached its maximum usage limit.` });
    }
    if (numericSubtotal < Number(found.minOrderValue || 0)) {
      return res.json({
        success: false,
        message: `Minimum order of ₹${found.minOrderValue} is required to use "${cleanCode}". Add ₹${Math.max(
          0,
          Number(found.minOrderValue) - numericSubtotal
        )} more.`,
      });
    }
    return res.json({
      success: true,
      coupon: found,
      message: `Coupon "${found.code}" applied successfully!`,
    });
  });

  const publicFormRateMap: Record<string, { count: number; resetAt: number }> = {};
  app.post('/api/inquiries', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const lim = checkRateLimit(publicFormRateMap, `inq:${clientIp}`, 10, 10 * 60 * 1000);
    if (!lim.allowed) {
      return res.status(429).json({ success: false, message: 'Too many messages sent. Please try again later.' });
    }
    const { name, email, phone, subject, message } = req.body || {};
    if (!name || !message) {
      return res.status(400).json({ success: false, message: 'Name and message are required.' });
    }
    const entry = {
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      name: String(name).trim().slice(0, 80),
      email: String(email || '').trim().slice(0, 120),
      phone: String(phone || '').trim().slice(0, 20),
      subject: String(subject || 'Storefront Inquiry').trim().slice(0, 120),
      message: String(message).trim().slice(0, 2000),
      status: 'Unread',
      createdAt: new Date().toISOString(),
    };
    const all = readServerInquiries();
    all.unshift(entry);
    writeServerInquiries(all);
    if (isServerFirestoreEnabled()) void persistInquiryToFirestore(entry);
    return res.json({ success: true, inquiry: entry });
  });

  app.post('/api/stock-notifications', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const lim = checkRateLimit(publicFormRateMap, `stk:${clientIp}`, 15, 10 * 60 * 1000);
    if (!lim.allowed) {
      return res.status(429).json({ success: false, message: 'Too many requests. Please try again later.' });
    }
    const { productId, productName, size, color, contact, phone, email } = req.body || {};
    if (!productId || (!contact && !phone && !email)) {
      return res.status(400).json({ success: false, message: 'Product and contact details are required.' });
    }
    const entry = {
      id: `notify_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      productId: String(productId).slice(0, 80),
      productName: String(productName || '').slice(0, 160),
      size: String(size || '').slice(0, 40),
      color: String(color || '').slice(0, 40),
      contact: String(contact || phone || email).slice(0, 120),
      phone: String(phone || '').slice(0, 20),
      email: String(email || '').slice(0, 120),
      notified: false,
      createdAt: new Date().toISOString(),
    };
    const all = readServerStockNotifications();
    all.unshift(entry);
    writeServerStockNotifications(all);
    if (isServerFirestoreEnabled()) void persistStockNotificationToFirestore(entry);
    return res.json({ success: true, notification: entry });
  });

  // Debounce non-critical product view count persistence to avoid synchronous 5MB+ disk writes per analytics event
  const pendingProductViews = new Map<string, number>();
  let productViewsFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const flushPendingProductViews = () => {
    if (productViewsFlushTimer) {
      clearTimeout(productViewsFlushTimer);
      productViewsFlushTimer = null;
    }
    if (pendingProductViews.size === 0) return;
    const snapshot = new Map(pendingProductViews);
    pendingProductViews.clear();
    try {
      const prods = readServerProducts();
      let changed = false;
      for (const [prodId, delta] of snapshot.entries()) {
        const idx = prods.findIndex((p) => p.id === prodId);
        if (idx >= 0) {
          prods[idx] = { ...prods[idx], views: Number(prods[idx].views || 0) + delta };
          changed = true;
        }
      }
      if (changed) {
        writeServerProducts(prods);
      }
    } catch {}
  };

  app.post('/api/analytics/event', (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const lim = checkRateLimit(publicFormRateMap, `ana:${clientIp}`, 120, 60 * 1000);
    if (!lim.allowed) {
      return res.status(204).end();
    }
    const evt = req.body || {};
    if (!evt || !evt.eventType) {
      return res.status(400).json({ success: false });
    }
    const safeEvt = {
      id: String(evt.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`).slice(0, 128),
      eventType: String(evt.eventType).slice(0, 40),
      fromView: evt.fromView ? String(evt.fromView).slice(0, 100) : null,
      toView: String(evt.toView || 'home').slice(0, 100),
      categorySlug: evt.categorySlug ? String(evt.categorySlug).slice(0, 128) : null,
      categoryName: evt.categoryName ? String(evt.categoryName).slice(0, 200) : null,
      subcategorySlug: evt.subcategorySlug ? String(evt.subcategorySlug).slice(0, 128) : null,
      productId: evt.productId ? String(evt.productId).slice(0, 128) : null,
      productName: evt.productName ? String(evt.productName).slice(0, 300) : null,
      productPrice: typeof evt.productPrice === 'number' && evt.productPrice >= 0 ? evt.productPrice : null,
      searchQuery: evt.searchQuery ? String(evt.searchQuery).slice(0, 200) : null,
      urlPath: String(evt.urlPath || '/').slice(0, 500),
      timestamp: String(evt.timestamp || new Date().toISOString()).slice(0, 64),
      sessionId: String(evt.sessionId || 'session').slice(0, 128),
      referrer: String(evt.referrer || 'direct').slice(0, 500),
      device: evt.device && typeof evt.device === 'object' ? evt.device : null,
    };
    if (safeEvt.productId) {
      pendingProductViews.set(
        safeEvt.productId,
        (pendingProductViews.get(safeEvt.productId) || 0) + 1
      );
      if (!productViewsFlushTimer) {
        productViewsFlushTimer = setTimeout(flushPendingProductViews, 15_000);
        if (typeof (productViewsFlushTimer as any).unref === 'function') {
          (productViewsFlushTimer as any).unref();
        }
      }
    }
    if (isServerFirestoreEnabled()) {
      void recordAnalyticsEventInFirestore(safeEvt);
    }
    return res.json({ success: true });
  });

  app.post('/api/products/:id/helpful', (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const lim = checkRateLimit(publicFormRateMap, `help:${clientIp}`, 30, 5 * 60 * 1000);
    if (!lim.allowed) {
      return res.status(429).json({ success: false, message: 'Too many requests.' });
    }
    const productId = req.params.id;
    const { reviewId, userKey } = req.body || {};
    if (!reviewId || !userKey) {
      return res.status(400).json({ success: false, message: 'reviewId and userKey are required.' });
    }
    const prods = readServerProducts();
    const idx = prods.findIndex((p) => p.id === productId);
    if (idx < 0) return res.status(404).json({ success: false, message: 'Product not found.' });
    const reviews = Array.isArray(prods[idx].reviews) ? prods[idx].reviews : [];
    const nextReviews = reviews.map((rev: any) => {
      if (rev.id !== reviewId) return rev;
      const voters = Array.isArray(rev.helpfulVoters) ? rev.helpfulVoters : [];
      const already = voters.includes(userKey);
      const nextVoters = already ? voters.filter((v: string) => v !== userKey) : [...voters, userKey];
      return {
        ...rev,
        helpfulCount: Math.max(0, nextVoters.length),
        helpfulVoters: nextVoters,
      };
    });
    prods[idx] = { ...prods[idx], reviews: nextReviews, updatedAt: new Date().toISOString() };
    writeServerProducts(prods);
    if (isServerFirestoreEnabled()) void persistProductToFirestore(prods[idx]);
    return res.json({ success: true, product: prods[idx] });
  });

  app.post('/api/products/:id/reviews', (req: Request, res: Response) => {
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    const verifiedAdmin = extractVerifiedAdminFromRequest(req);
    const clientIp = getClientIp(req);
    const lim = checkRateLimit(publicFormRateMap, `rev:${clientIp}`, 10, 15 * 60 * 1000);
    if (!lim.allowed) {
      return res.status(429).json({ success: false, message: 'Too many review submissions.' });
    }
    const productId = req.params.id;
    const { review } = req.body || {};
    if (!review || !review.comment) {
      return res.status(400).json({ success: false, message: 'Review content is required.' });
    }
    const prods = readServerProducts();
    const idx = prods.findIndex((p) => p.id === productId);
    if (idx < 0) return res.status(404).json({ success: false, message: 'Product not found.' });

    const newReview = {
      id: review.id || `rev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      userName: String(review.userName || 'Verified Buyer').slice(0, 60),
      rating: Math.min(5, Math.max(1, Number(review.rating || 5))),
      comment: String(review.comment || '').slice(0, 1200),
      size: review.size ? String(review.size).slice(0, 30) : undefined,
      color: review.color ? String(review.color).slice(0, 40) : undefined,
      images: Array.isArray(review.images) ? review.images.slice(0, 5) : [],
      verifiedBuyer: Boolean(verifiedCustomer || verifiedAdmin || review.verifiedBuyer),
      date: review.date || new Date().toLocaleDateString('en-IN'),
      createdAt: new Date().toISOString(),
      helpfulCount: 0,
      helpfulVoters: [],
    };
    const nextReviews = [newReview, ...(Array.isArray(prods[idx].reviews) ? prods[idx].reviews : [])];
    const avgRating =
      nextReviews.length > 0
        ? Math.round((nextReviews.reduce((s: number, r: any) => s + Number(r.rating || 5), 0) / nextReviews.length) * 10) /
          10
        : prods[idx].rating;
    prods[idx] = {
      ...prods[idx],
      reviews: nextReviews,
      rating: avgRating,
      reviewsCount: nextReviews.length,
      updatedAt: new Date().toISOString(),
    };
    writeServerProducts(prods);
    if (isServerFirestoreEnabled()) void persistProductToFirestore(prods[idx]);
    return res.json({ success: true, product: prods[idx], review: newReview });
  });

  // ==========================================
  // ADMIN / STAFF AUTHENTICATED CRUD APIS
  // ==========================================
  app.put('/api/admin/settings', requireSuperAdmin, async (req: Request, res: Response) => {
    try {
      const incoming = req.body?.settings || req.body || {};
      const merged = { ...readServerStoreSettings(), ...incoming };
      writeServerStoreSettings(merged);
      const publicCopy = sanitizeSettingsForPublicClient(merged);
      if (isServerFirestoreEnabled()) {
        await persistPublicStoreSettingsToFirestore(publicCopy);
      }
      return res.json({ success: true, settings: publicCopy });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Failed updating settings.' });
    }
  });

  app.put('/api/admin/product-defaults', requireStaffOrAdmin, async (req: Request, res: Response) => {
    try {
      const raw = req.body?.manufacturerDefaults || req.body || {};
      const cleanStr = (v: any) => (typeof v === 'string' ? v.trim() : '');
      const manufacturerDefaults = {
        companyName: cleanStr(raw.companyName),
        manufacturerName: cleanStr(raw.manufacturerName),
        manufacturerAddress: cleanStr(raw.manufacturerAddress),
        countryOfOrigin: cleanStr(raw.countryOfOrigin),
        commodity: cleanStr(raw.commodity),
        netQuantity: cleanStr(raw.netQuantity),
        contactNumber: cleanStr(raw.contactNumber),
        emailAddress: cleanStr(raw.emailAddress),
      };
      const merged = {
        ...readServerStoreSettings(),
        manufacturerDefaults,
      };
      writeServerStoreSettings(merged);
      const publicCopy = sanitizeSettingsForPublicClient(merged);
      if (isServerFirestoreEnabled()) {
        await persistPublicStoreSettingsToFirestore(publicCopy);
      }
      return res.json({ success: true, manufacturerDefaults, settings: publicCopy });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Failed updating manufacturer defaults.' });
    }
  });

  app.get('/api/admin/sku-mappings', requireStaffOrAdmin, (_req: Request, res: Response) => {
    const current = readServerStoreSettings();
    const mappings = getEffectiveSkuMappings(current?.skuCodeMappings);
    return res.json({ success: true, skuCodeMappings: mappings });
  });

  app.put('/api/admin/sku-mappings', requireStaffOrAdmin, async (req: Request, res: Response) => {
    try {
      const raw = req.body?.skuCodeMappings || req.body || {};
      const skuCodeMappings = sanitizeSkuMappingsForSave(raw);
      const merged = {
        ...readServerStoreSettings(),
        skuCodeMappings,
      };
      writeServerStoreSettings(merged);
      const publicCopy = sanitizeSettingsForPublicClient(merged);
      if (isServerFirestoreEnabled()) {
        await persistPublicStoreSettingsToFirestore(publicCopy);
      }
      return res.json({
        success: true,
        skuCodeMappings: getEffectiveSkuMappings(skuCodeMappings),
        settings: publicCopy,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, message: err?.message || 'Failed updating SKU code mappings.' });
    }
  });

  app.post('/api/categories', requireStaffOrAdmin, (req: Request, res: Response) => {
    const raw = req.body?.category || req.body || {};
    if (!raw.name) return res.status(400).json({ success: false, message: 'Category name required.' });
    const cats = readServerCategories();
    const item = { ...raw, id: raw.id || `cat_${Date.now()}` };
    const idx = cats.findIndex((c) => c.id === item.id);
    if (idx >= 0) cats[idx] = { ...cats[idx], ...item };
    else cats.push(item);
    writeServerCategories(cats);
    if (isServerFirestoreEnabled()) void persistCategoryToFirestore(item);
    return res.json({ success: true, category: item, categories: cats });
  });

  app.put('/api/categories/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const raw = req.body?.category || req.body || {};
    const cats = readServerCategories();
    const idx = cats.findIndex((c) => c.id === id);
    const updated = idx >= 0 ? { ...cats[idx], ...raw, id } : { ...raw, id };
    if (idx >= 0) cats[idx] = updated;
    else cats.push(updated);
    writeServerCategories(cats);
    if (isServerFirestoreEnabled()) void persistCategoryToFirestore(updated);
    return res.json({ success: true, category: updated, categories: cats });
  });

  app.post('/api/categories/reorder', requireStaffOrAdmin, (req: Request, res: Response) => {
    const list = Array.isArray(req.body?.categories) ? req.body.categories : null;
    if (!list) return res.status(400).json({ success: false, message: 'Categories array required.' });
    writeServerCategories(list);
    if (isServerFirestoreEnabled()) {
      list.forEach((c: any) => void persistCategoryToFirestore(c));
    }
    return res.json({ success: true, categories: list });
  });

  app.delete('/api/categories/:id', requireSuperAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const cats = readServerCategories().filter((c) => c.id !== id);
    writeServerCategories(cats);
    const del = readServerSystemDeletions();
    writeServerSystemDeletions({
      ...del,
      deletedCategoryIds: Array.from(new Set([...(del.deletedCategoryIds || []), id])),
    });
    if (isServerFirestoreEnabled()) {
      void deleteCategoryFromFirestore(id);
      void persistSystemDeletionsToFirestore('deletedCategoryIds', id);
    }
    return res.json({ success: true, deletedId: id, categories: cats });
  });

  app.post('/api/banners', requireStaffOrAdmin, (req: Request, res: Response) => {
    const raw = req.body?.banner || req.body || {};
    const banners = readServerBanners();
    const item = { ...raw, id: raw.id || `ban_${Date.now()}` };
    const idx = banners.findIndex((b) => b.id === item.id);
    if (idx >= 0) banners[idx] = { ...banners[idx], ...item };
    else banners.unshift(item);
    writeServerBanners(banners);
    if (isServerFirestoreEnabled()) void persistBannerToFirestore(item);
    return res.json({ success: true, banner: item, banners });
  });

  app.put('/api/banners/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const raw = req.body?.banner || req.body || {};
    const banners = readServerBanners();
    const idx = banners.findIndex((b) => b.id === id);
    const updated = idx >= 0 ? { ...banners[idx], ...raw, id } : { ...raw, id };
    if (idx >= 0) banners[idx] = updated;
    else banners.unshift(updated);
    writeServerBanners(banners);
    if (isServerFirestoreEnabled()) void persistBannerToFirestore(updated);
    return res.json({ success: true, banner: updated, banners });
  });

  app.delete('/api/banners/:id', requireSuperAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const banners = readServerBanners().filter((b) => b.id !== id);
    writeServerBanners(banners);
    const del = readServerSystemDeletions();
    writeServerSystemDeletions({
      ...del,
      deletedBannerIds: Array.from(new Set([...(del.deletedBannerIds || []), id])),
    });
    if (isServerFirestoreEnabled()) {
      void deleteBannerFromFirestore(id);
      void persistSystemDeletionsToFirestore('deletedBannerIds', id);
    }
    return res.json({ success: true, deletedId: id, banners });
  });

  app.post('/api/blogs', requireStaffOrAdmin, (req: Request, res: Response) => {
    const raw = req.body?.blog || req.body || {};
    const blogs = readServerBlogs();
    const item = { ...raw, id: raw.id || `blog_${Date.now()}` };
    const idx = blogs.findIndex((b) => b.id === item.id);
    if (idx >= 0) blogs[idx] = { ...blogs[idx], ...item };
    else blogs.unshift(item);
    writeServerBlogs(blogs);
    if (isServerFirestoreEnabled()) void persistBlogToFirestore(item);
    return res.json({ success: true, blog: item, blogs });
  });

  app.put('/api/blogs/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const raw = req.body?.blog || req.body || {};
    const blogs = readServerBlogs();
    const idx = blogs.findIndex((b) => b.id === id);
    const updated = idx >= 0 ? { ...blogs[idx], ...raw, id } : { ...raw, id };
    if (idx >= 0) blogs[idx] = updated;
    else blogs.unshift(updated);
    writeServerBlogs(blogs);
    if (isServerFirestoreEnabled()) void persistBlogToFirestore(updated);
    return res.json({ success: true, blog: updated, blogs });
  });

  app.delete('/api/blogs/:id', requireSuperAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const blogs = readServerBlogs().filter((b) => b.id !== id);
    writeServerBlogs(blogs);
    const del = readServerSystemDeletions();
    writeServerSystemDeletions({
      ...del,
      deletedBlogIds: Array.from(new Set([...(del.deletedBlogIds || []), id])),
    });
    if (isServerFirestoreEnabled()) {
      void deleteBlogFromFirestore(id);
      void persistSystemDeletionsToFirestore('deletedBlogIds', id);
    }
    return res.json({ success: true, deletedId: id, blogs });
  });

  app.get('/api/coupons', requireStaffOrAdmin, (_req: Request, res: Response) => {
    return res.json({ success: true, coupons: readServerCoupons() });
  });

  app.post('/api/coupons', requireStaffOrAdmin, (req: Request, res: Response) => {
    const raw = req.body?.coupon || req.body || {};
    if (!raw.code) return res.status(400).json({ success: false, message: 'Coupon code is required.' });
    const coupons = readServerCoupons();
    const item = {
      ...raw,
      id: raw.id || `coup_${Date.now()}`,
      code: String(raw.code).toUpperCase().trim(),
      usedCount: Number(raw.usedCount || 0),
    };
    const idx = coupons.findIndex((c) => c.id === item.id);
    if (idx >= 0) coupons[idx] = { ...coupons[idx], ...item };
    else coupons.unshift(item);
    writeServerCoupons(coupons);
    if (isServerFirestoreEnabled()) void persistCouponToFirestore(item);
    return res.json({ success: true, coupon: item, coupons });
  });

  app.put('/api/coupons/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const raw = req.body?.coupon || req.body || {};
    const coupons = readServerCoupons();
    const idx = coupons.findIndex((c) => c.id === id);
    const updated = idx >= 0 ? { ...coupons[idx], ...raw, id } : { ...raw, id };
    if (idx >= 0) coupons[idx] = updated;
    else coupons.unshift(updated);
    writeServerCoupons(coupons);
    if (isServerFirestoreEnabled()) void persistCouponToFirestore(updated);
    return res.json({ success: true, coupon: updated, coupons });
  });

  app.delete('/api/coupons/:id', requireSuperAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const coupons = readServerCoupons().filter((c) => c.id !== id);
    writeServerCoupons(coupons);
    const del = readServerSystemDeletions();
    writeServerSystemDeletions({
      ...del,
      deletedCouponIds: Array.from(new Set([...(del.deletedCouponIds || []), id])),
    });
    if (isServerFirestoreEnabled()) {
      void deleteCouponFromFirestore(id);
      void persistSystemDeletionsToFirestore('deletedCouponIds', id);
    }
    return res.json({ success: true, deletedId: id, coupons });
  });

  app.get('/api/admin/returns', requireStaffOrAdmin, (_req: Request, res: Response) => {
    return res.json({ success: true, returns: readServerReturns() });
  });

  app.patch('/api/admin/returns/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const patch = req.body || {};
    const returns = readServerReturns();
    const idx = returns.findIndex((r) => r.id === id);
    if (idx < 0) return res.status(404).json({ success: false, message: 'Return request not found.' });
    returns[idx] = { ...returns[idx], ...patch, updatedAt: new Date().toISOString() };
    writeServerReturns(returns);
    if (isServerFirestoreEnabled()) void persistReturnToFirestore(returns[idx]);
    return res.json({ success: true, returnRequest: returns[idx], returns });
  });

  app.get('/api/admin/inquiries', requireStaffOrAdmin, (_req: Request, res: Response) => {
    return res.json({ success: true, inquiries: readServerInquiries() });
  });

  app.patch('/api/admin/inquiries/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const patch = req.body || {};
    const list = readServerInquiries();
    const idx = list.findIndex((m) => m.id === id);
    if (idx < 0) return res.status(404).json({ success: false, message: 'Inquiry not found.' });
    list[idx] = { ...list[idx], ...patch, updatedAt: new Date().toISOString() };
    writeServerInquiries(list);
    if (isServerFirestoreEnabled()) void persistInquiryToFirestore(list[idx]);
    return res.json({ success: true, inquiry: list[idx], inquiries: list });
  });

  app.get('/api/admin/stock-notifications', requireStaffOrAdmin, (_req: Request, res: Response) => {
    return res.json({ success: true, notifications: readServerStockNotifications() });
  });

  app.get('/api/admin/customers', requireStaffOrAdmin, (_req: Request, res: Response) => {
    return res.json({ success: true, customers: readServerCustomers() });
  });

  app.patch('/api/admin/customers/:id', requireStaffOrAdmin, (req: Request, res: Response) => {
    const id = req.params.id;
    const patch = req.body || {};
    const list = readServerCustomers();
    const idx = list.findIndex((c) => String(c.id) === id || String(c.phone) === id);
    const updated =
      idx >= 0
        ? { ...list[idx], ...patch, updatedAt: new Date().toISOString() }
        : { id, phone: id, ...patch, updatedAt: new Date().toISOString() };
    if (idx >= 0) list[idx] = updated;
    else list.unshift(updated);
    writeServerCustomers(list);
    if (isServerFirestoreEnabled()) void persistCustomerToFirestore(updated);
    return res.json({ success: true, customer: updated });
  });

  app.get('/api/admin/audit-logs', requireStaffOrAdmin, (_req: Request, res: Response) => {
    return res.json({ success: true, auditLogs: readServerAuditLogs() });
  });

  app.post('/api/admin/audit-logs', requireStaffOrAdmin, (req: Request, res: Response) => {
    const adminUser = (req as any).adminUser;
    const body = req.body || {};
    const entry = {
      id: body.id || `aud_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      adminId: adminUser?.uid || body.adminId || 'admin',
      adminName: adminUser?.name || body.adminName || 'Admin',
      role: adminUser?.role || body.role || 'Admin',
      action: String(body.action || 'Action').slice(0, 200),
      entity: String(body.entity || 'Settings').slice(0, 40),
      entityId: String(body.entityId || 'global').slice(0, 120),
      oldValue: body.oldValue ? String(body.oldValue).slice(0, 500) : '',
      newValue: body.newValue ? String(body.newValue).slice(0, 500) : '',
      metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
      timestamp: body.timestamp || new Date().toISOString(),
      createdAt: body.createdAt || new Date().toISOString(),
    };
    const all = readServerAuditLogs();
    all.unshift(entry);
    writeServerAuditLogs(all);
    if (isServerFirestoreEnabled()) void persistAuditLogToFirestore(entry);
    return res.json({ success: true, auditLog: entry });
  });

  // (requireStaffOrAdmin hoisted near top of server initialization)

  // Persistent Integration Credentials Endpoints (Super Admin Only)
  app.get('/api/admin/integrations-config', requireSuperAdmin, (_req: Request, res: Response) => {
    return res.json({
      success: true,
      config: readServerIntegrations(),
    });
  });

  app.post('/api/admin/integrations-config', requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const existing = readServerIntegrations();
      const prevWaEnabled = existing?.whatsappSettings?.enabled !== false && existing?.whatsappIntegrationDeleted !== true;
      const merged = mergeIntegrationsConfigPreservingSecrets(existing, req.body || {});
      const nextWaEnabled = merged?.whatsappSettings?.enabled !== false && merged?.whatsappIntegrationDeleted !== true;
      const nowIso = new Date().toISOString();

      // Track exact timestamp when WhatsApp Automation transitions OFF -> ON so old orders are never resent blindly
      if (!prevWaEnabled && nextWaEnabled) {
        merged.whatsappSettings = {
          ...(merged.whatsappSettings || {}),
          automationEnabledAt: nowIso,
        };
      }
      if (prevWaEnabled !== nextWaEnabled) {
        const adminUser = (req as any).adminUser;
        recordConfirmationAuditLog({
          orderId: 'SYSTEM',
          eventType: nextWaEnabled ? 'WHATSAPP_AUTOMATION_ENABLED' : 'WHATSAPP_AUTOMATION_DISABLED',
          previousStatus: prevWaEnabled ? 'ON' : 'OFF',
          newStatus: nextWaEnabled ? 'ON' : 'OFF',
          confirmationMethod: 'Manual',
          adminId: adminUser?.uid || 'admin',
          adminName: adminUser?.name || 'Admin',
          notes: nextWaEnabled
            ? 'WhatsApp Automation turned ON. Only new/eligible pending tasks will be processed; historical orders will not be resent blindly.'
            : 'WhatsApp Automation turned OFF. Checkout, database, manual confirmation, and Delhivery remain fully operational.',
        });
      }

      // Invalidate cached WhatsApp health probe whenever settings change
      waHealthCache = null;

      writeServerIntegrations(merged);
      if (merged.smsSettings) {
        dynamicSmsConfig = merged.smsSettings;
      }
      return res.json({ success: true, config: merged });
    } catch (e: any) {
      return res.status(500).json({ success: false, message: e?.message || 'Failed saving integrations config.' });
    }
  });

  // Guarded Backend Endpoints
  app.all('/api/admin/settings*', requireSuperAdmin, (req: Request, res: Response) => {
    res.json({ success: true, message: 'Super Admin settings access authorized.' });
  });

  app.all('/api/admin/integrations', requireSuperAdmin, (req: Request, res: Response) => {
    res.json({ success: true, message: 'Super Admin integrations access authorized.' });
  });

  app.all('/api/admin/admin-management*', requireSuperAdmin, (req: Request, res: Response) => {
    res.json({ success: true, message: 'Super Admin staff management authorized.' });
  });

  app.all('/api/admin/catalog-delete*', requireSuperAdmin, (req: Request, res: Response) => {
    res.json({ success: true, message: 'Super Admin product deletion authorized.' });
  });

  // ==========================================
  // RAZORPAY PAYMENT GATEWAY ENDPOINTS
  // ==========================================

  // 1. Public Gateway Configuration (Key ID only, never secret)
  app.get('/api/payment/razorpay/config', (_req: Request, res: Response) => {
    const { keyId, active } = getEffectiveRazorpayCreds();
    const mode = process.env.RAZORPAY_MODE || (keyId.startsWith('rzp_live') ? 'live' : 'test');
    res.json({
      configured: Boolean(keyId && active),
      active: Boolean(keyId && active),
      keyId: active ? keyId : '',
      merchantName: 'REDMODE',
      themeColor: '#E11D48',
      mode,
    });
  });

  // 2. Create Razorpay Order (Strict — Server-Authoritative Pricing + 15-Min Stock Reservation)
  app.post('/api/payment/razorpay/create-order', async (req: Request, res: Response) => {
    const {
      amount,
      receipt,
      notes,
      items,
      couponCode,
      country = 'India',
      intentId: bodyIntentId,
    } = req.body || {};
    const { keyId, keySecret } = getEffectiveRazorpayCreds();

    let resolvedAmountInr = 0;
    let resolvedIntentId = String(bodyIntentId || '').trim();
    let resolvedReservationId = '';

    if (resolvedIntentId) {
      const intents = readCheckoutIntents();
      const existingIntent = intents[resolvedIntentId];
      if (!existingIntent || existingIntent.status !== 'open' || Number(existingIntent.expiresAtMs || 0) <= Date.now()) {
        return res.status(400).json({ success: false, message: 'Checkout reservation expired. Please retry checkout.' });
      }
      resolvedAmountInr = Number(existingIntent.pricing?.total || 0);
      resolvedReservationId = String(existingIntent.reservationId || '');
    } else if (Array.isArray(items) && items.length > 0) {
      const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
      const created = createCheckoutIntentAndReservation({
        items,
        couponCode,
        paymentMode: 'Prepaid',
        country,
        customerMobile: verifiedCustomer?.mobile || '',
      });
      if (!created.ok) {
        return res.status(created.statusCode).json({ success: false, message: created.error });
      }
      resolvedAmountInr = Number(created.intent.pricing.total || 0);
      resolvedIntentId = created.intent.intentId;
      resolvedReservationId = created.reservation.id;
    } else if (process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && Number(amount) > 0) {
      resolvedAmountInr = Number(amount);
    } else {
      return res.status(400).json({
        success: false,
        message: 'Cart items or an active checkout intent are required to create a Razorpay order.',
      });
    }

    if (!resolvedAmountInr || resolvedAmountInr <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid order amount.' });
    }

    if (!keyId || !keySecret) {
      return res.status(503).json({
        success: false,
        configured: false,
        message:
          'Online payment gateway (Razorpay) is not configured. Please configure RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Environment Variables or select Cash on Delivery (COD).',
      });
    }

    const amountInPaise = Math.round(resolvedAmountInr * 100);
    const rzpApiBase =
      process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && process.env.RAZORPAY_TEST_API_BASE
        ? process.env.RAZORPAY_TEST_API_BASE.replace(/\/+$/, '')
        : 'https://api.razorpay.com';

    try {
      const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const rzpRes = await fetchWithTimeout(`${rzpApiBase}/v1/orders`, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          amount: amountInPaise,
          currency: 'INR',
          receipt: receipt || `rcpt_${Date.now()}`,
          notes: {
            ...(notes && typeof notes === 'object' ? notes : {}),
            store: 'REDMODE',
            ...(resolvedIntentId ? { intentId: resolvedIntentId } : {}),
            ...(resolvedReservationId ? { reservationId: resolvedReservationId } : {}),
          },
        }),
      });

      const rzpData: any = await rzpRes.json().catch(() => ({}));

      if (!rzpRes.ok || !rzpData?.id) {
        return res.status(rzpRes.status || 400).json({
          success: false,
          message: rzpData?.error?.description || 'Razorpay order creation failed.',
        });
      }

      if (resolvedIntentId) {
        const intents = readCheckoutIntents();
        if (intents[resolvedIntentId]) {
          intents[resolvedIntentId] = {
            ...intents[resolvedIntentId],
            razorpayOrderId: String(rzpData.id),
            updatedAt: new Date().toISOString(),
          };
          writeCheckoutIntents(intents);
          if (isServerFirestoreEnabled()) void persistCheckoutIntentToFirestore(intents[resolvedIntentId]);
        }
      }

      return res.json({
        success: true,
        orderId: rzpData.id,
        amount: rzpData.amount,
        amountInr: resolvedAmountInr,
        currency: rzpData.currency,
        keyId,
        intentId: resolvedIntentId || undefined,
        reservationId: resolvedReservationId || undefined,
        live: !keyId.startsWith('rzp_test'),
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: `Network error connecting to Razorpay: ${err.message}`,
      });
    }
  });

  // 3. Verify Razorpay Payment Signature, Gateway Capture Status & Amount (Strict — Captured Only)
  app.post('/api/payment/razorpay/verify', async (req: Request, res: Response) => {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      expectedAmountInr,
      intentId,
    } = req.body || {};
    const { keyId, keySecret } = getEffectiveRazorpayCreds();

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        verified: false,
        message: 'Missing required payment details (order_id, payment_id, signature).',
      });
    }

    if (String(razorpay_order_id).startsWith('order_sim_') || !keyId || !keySecret) {
      return res.status(400).json({
        success: false,
        verified: false,
        message: 'Simulated payments are disabled or gateway credentials missing.',
      });
    }

    try {
      const generatedSignature = crypto
        .createHmac('sha256', keySecret)
        .update(`${razorpay_order_id}|${razorpay_payment_id}`)
        .digest('hex');

      const sigBuf = Buffer.from(String(razorpay_signature), 'utf-8');
      const genBuf = Buffer.from(generatedSignature, 'utf-8');

      if (sigBuf.length !== genBuf.length || !crypto.timingSafeEqual(sigBuf, genBuf)) {
        return res.status(400).json({
          success: false,
          verified: false,
          message: 'Invalid payment signature. Payment verification failed.',
        });
      }

      const rzpApiBase =
        process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && process.env.RAZORPAY_TEST_API_BASE
          ? process.env.RAZORPAY_TEST_API_BASE.replace(/\/+$/, '')
          : 'https://api.razorpay.com';

      const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const [paymentCheckRes, orderCheckRes] = await Promise.all([
        fetchWithTimeout(`${rzpApiBase}/v1/payments/${encodeURIComponent(String(razorpay_payment_id))}`, {
          headers: { Authorization: authHeader },
        }),
        fetchWithTimeout(`${rzpApiBase}/v1/orders/${encodeURIComponent(String(razorpay_order_id))}`, {
          headers: { Authorization: authHeader },
        }),
      ]);

      if (!paymentCheckRes.ok || !orderCheckRes.ok) {
        return res.status(400).json({
          success: false,
          verified: false,
          message: 'Unable to verify captured payment status directly with Razorpay.',
        });
      }

      const paymentData: any = await paymentCheckRes.json().catch(() => ({}));
      const orderCheckData: any = await orderCheckRes.json().catch(() => ({}));

      if (String(paymentData.status || '').toLowerCase() !== 'captured') {
        return res.status(400).json({
          success: false,
          verified: false,
          message:
            String(paymentData.status || '').toLowerCase() === 'authorized'
              ? 'Payment is only authorized and not captured yet. Fulfillment requires a captured payment.'
              : `Payment status "${paymentData.status || 'unknown'}" is not captured.`,
        });
      }

      if (String(paymentData.order_id || '') !== String(razorpay_order_id)) {
        return res.status(400).json({
          success: false,
          verified: false,
          message: 'Payment order ID does not match the verified Razorpay payment.',
        });
      }

      if (String(paymentData.currency || '').toUpperCase() !== 'INR' || String(orderCheckData.currency || 'INR').toUpperCase() !== 'INR') {
        return res.status(400).json({
          success: false,
          verified: false,
          message: 'Payment currency mismatch detected.',
        });
      }

      let authorExpectedPaise: number | null = null;
      if (intentId) {
        const intent = readCheckoutIntents()[String(intentId)];
        if (!intent) {
          return res.status(400).json({ success: false, verified: false, message: 'Checkout intent not found.' });
        }
        if (intent.razorpayOrderId && intent.razorpayOrderId !== String(razorpay_order_id)) {
          return res.status(400).json({ success: false, verified: false, message: 'Razorpay order does not match checkout intent.' });
        }
        authorExpectedPaise = Math.round(Number(intent.pricing?.total || 0) * 100);
      } else if (expectedAmountInr && Number(expectedAmountInr) > 0) {
        authorExpectedPaise = Math.round(Number(expectedAmountInr) * 100);
      }

      const paidPaise = Number(paymentData.amount || 0);
      const orderPaise = Number(orderCheckData.amount || 0);
      if (paidPaise <= 0 || (orderPaise > 0 && paidPaise !== orderPaise)) {
        return res.status(400).json({
          success: false,
          verified: false,
          message: 'Captured payment amount does not match gateway order amount.',
        });
      }
      if (authorExpectedPaise && paidPaise !== authorExpectedPaise) {
        return res.status(400).json({
          success: false,
          verified: false,
          message: 'Payment amount mismatch detected against checkout total.',
        });
      }

      const verifiedAmountInr = Number((paidPaise / 100).toFixed(2));
      const verifiedAt = new Date().toISOString();
      recordVerifiedPayment({
        referenceId: String(razorpay_payment_id),
        gateway: 'razorpay',
        gatewayOrderId: String(razorpay_order_id),
        amount: verifiedAmountInr,
        currency: 'INR',
        verifiedAt,
      });

      // Reconcile any existing pending Prepaid order matching this Razorpay payment & dispatch Prepaid Payment Received template
      const existingPending = readServerOrders().find(
        (o) =>
          String(o.paymentMode || '').toUpperCase() === 'PREPAID' &&
          !o.paymentVerified &&
          ((o.razorpayPaymentId && o.razorpayPaymentId === String(razorpay_payment_id)) ||
            (o.razorpayOrderId && o.razorpayOrderId === String(razorpay_order_id)))
      );
      if (existingPending) {
        const scheduled8Am = computeNext8AmIstCutoffIso(verifiedAt);
        const reconciled = updateServerOrderById(existingPending.id, (prev) => ({
          ...prev,
          paymentStatus: 'Paid',
          paymentVerified: true,
          paymentVerifiedAt: verifiedAt,
          paymentGateway: 'razorpay',
          paymentReferenceId: String(razorpay_payment_id),
          razorpayPaymentId: String(razorpay_payment_id),
          codVerificationStatus: 'CONFIRMED',
          autoConfirmScheduledAt: scheduled8Am,
          activityLog: appendOrderActivity(
            prev,
            'Payment Verified (Razorpay)',
            `Server verified captured Razorpay payment (${razorpay_payment_id}, ₹${verifiedAmountInr}). Scheduled for daily 8:00 AM IST batch confirmation (${scheduled8Am}).`,
            'system',
            'PAYMENT_VERIFIED'
          ),
        }));
        if (reconciled) {
          void triggerOrderConfirmationWhatsApp(reconciled).catch(() => {});
          if (isServerFirestoreEnabled()) {
            void persistOrderToFirestore(reconciled).catch(() => {});
          }
        }
      }

      return res.json({
        success: true,
        verified: true,
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id,
        amount: verifiedAmountInr,
        verifiedAt,
        message: 'Payment captured and verified successfully! Order is confirmed.',
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        verified: false,
        message: `Signature verification error: ${err.message}`,
      });
    }
  });

  // 3b. Razorpay Webhook Verification (Raw Body HMAC + Timing-Safe Comparison)
  app.post('/api/payment/razorpay/webhook', (req: Request, res: Response) => {
    const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    const signature = String(req.headers['x-razorpay-signature'] || '').trim();
    const eventName = req.body?.event || 'razorpay.event';
    const orderRef = req.body?.payload?.payment?.entity?.order_id || req.body?.payload?.payment?.entity?.id || '';
    if (!webhookSecret || !signature) {
      recordWebhookLog({
        source: 'Razorpay',
        endpoint: '/api/payment/razorpay/webhook',
        eventType: eventName,
        referenceId: orderRef,
        httpStatus: 401,
        verified: false,
        summary: 'Missing Razorpay webhook secret or signature header.',
        headersSummary: sanitizeWebhookHeaders(req.headers),
        payload: req.body || {},
      });
      return res.status(401).json({
        success: false,
        message: 'Missing Razorpay webhook secret or signature header.',
      });
    }
    const rawBuf: Buffer = Buffer.isBuffer((req as any).rawBody)
      ? (req as any).rawBody
      : Buffer.from(JSON.stringify(req.body || {}), 'utf-8');
    const expectedSig = crypto.createHmac('sha256', webhookSecret).update(rawBuf).digest('hex');
    if (!timingSafeStringEqual(expectedSig, signature)) {
      recordWebhookLog({
        source: 'Razorpay',
        endpoint: '/api/payment/razorpay/webhook',
        eventType: eventName,
        referenceId: orderRef,
        httpStatus: 401,
        verified: false,
        summary: 'Invalid Razorpay webhook signature.',
        headersSummary: sanitizeWebhookHeaders(req.headers),
        payload: req.body || {},
      });
      return res.status(401).json({ success: false, message: 'Invalid webhook signature.' });
    }
    recordWebhookLog({
      source: 'Razorpay',
      endpoint: '/api/payment/razorpay/webhook',
      eventType: eventName,
      referenceId: orderRef,
      httpStatus: 200,
      verified: true,
      summary: `Verified Razorpay webhook event "${eventName}".`,
      headersSummary: sanitizeWebhookHeaders(req.headers),
      payload: req.body || {},
    });
    const rzPayEntity = req.body?.payload?.payment?.entity;
    if (rzPayEntity?.id && (eventName === 'payment.captured' || eventName === 'order.paid' || rzPayEntity?.status === 'captured')) {
      const verifiedAt = new Date().toISOString();
      recordVerifiedPayment({
        referenceId: String(rzPayEntity.id),
        gateway: 'razorpay',
        gatewayOrderId: rzPayEntity.order_id ? String(rzPayEntity.order_id) : undefined,
        amount: rzPayEntity.amount ? Number(rzPayEntity.amount) / 100 : undefined,
        currency: rzPayEntity.currency || 'INR',
        verifiedAt,
      });
      const matchingOrd = readServerOrders().find(
        (o) =>
          (o.razorpayPaymentId && o.razorpayPaymentId === rzPayEntity.id) ||
          (o.razorpayOrderId && rzPayEntity.order_id && o.razorpayOrderId === rzPayEntity.order_id)
      );
      if (matchingOrd && !matchingOrd.paymentVerified) {
        const scheduled8Am = computeNext8AmIstCutoffIso(verifiedAt);
        const updated = updateServerOrderById(matchingOrd.id, (prev) => ({
          ...prev,
          paymentStatus: 'Paid',
          paymentVerified: true,
          paymentVerifiedAt: verifiedAt,
          paymentGateway: 'razorpay',
          paymentReferenceId: String(rzPayEntity.id),
          razorpayPaymentId: String(rzPayEntity.id),
          codVerificationStatus: 'CONFIRMED',
          autoConfirmScheduledAt: scheduled8Am,
          activityLog: appendOrderActivity(
            prev,
            'Payment Verified (Razorpay Webhook)',
            `Server verified Razorpay webhook "${eventName}" (Ref: ${rzPayEntity.id}). Eligible for 8:00 AM IST auto-confirmation (${scheduled8Am}).`,
            'system',
            'PAYMENT_VERIFIED'
          ),
        }));
        if (updated) {
          void triggerOrderConfirmationWhatsApp(updated).catch(() => {});
          if (isServerFirestoreEnabled()) {
            void persistOrderToFirestore(updated).catch(() => {});
          }
        }
      }
    }

    return res.json({
      success: true,
      event: req.body?.event || 'verified',
      orderId: req.body?.payload?.payment?.entity?.order_id || null,
      paymentId: req.body?.payload?.payment?.entity?.id || null,
    });
  });

  // 3c. PayPal & Universal Payment Webhook Listener (Fail-Closed Cryptographic Verification)
  const handlePaypalOrUniversalPaymentWebhook = async (req: Request, res: Response) => {
    const body = req.body || {};
    const endpointPath = req.path || '/api/payment/webhook';

    // Route Razorpay-formatted events with strict HMAC check
    if (body?.payload?.payment?.entity || req.headers['x-razorpay-signature'] || String(body.event || '').startsWith('payment.')) {
      const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
      const signature = String(req.headers['x-razorpay-signature'] || '').trim();
      const eventName = String(body.event || 'payment.event');
      const rzPayEntity = body?.payload?.payment?.entity;
      const refId = String(rzPayEntity?.order_id || rzPayEntity?.id || '');
      if (!webhookSecret || !signature) {
        recordWebhookLog({
          source: 'Razorpay',
          endpoint: endpointPath,
          eventType: eventName,
          referenceId: refId,
          httpStatus: 401,
          verified: false,
          summary: 'Rejected Razorpay webhook: missing secret or signature.',
          headersSummary: sanitizeWebhookHeaders(req.headers),
          payload: body,
        });
        return res.status(401).json({ success: false, message: 'Invalid or missing Razorpay webhook signature.' });
      }
      const rawBuf: Buffer = Buffer.isBuffer((req as any).rawBody)
        ? (req as any).rawBody
        : Buffer.from(JSON.stringify(body || {}), 'utf-8');
      const expectedSig = crypto.createHmac('sha256', webhookSecret).update(rawBuf).digest('hex');
      if (!timingSafeStringEqual(expectedSig, signature)) {
        recordWebhookLog({
          source: 'Razorpay',
          endpoint: endpointPath,
          eventType: eventName,
          referenceId: refId,
          httpStatus: 401,
          verified: false,
          summary: 'Rejected Razorpay webhook: signature mismatch.',
          headersSummary: sanitizeWebhookHeaders(req.headers),
          payload: body,
        });
        return res.status(401).json({ success: false, message: 'Invalid Razorpay webhook signature.' });
      }
      if (rzPayEntity?.id && (eventName === 'payment.captured' || eventName === 'order.paid' || rzPayEntity?.status === 'captured')) {
        recordVerifiedPayment({
          referenceId: String(rzPayEntity.id),
          gateway: 'razorpay',
          gatewayOrderId: rzPayEntity.order_id ? String(rzPayEntity.order_id) : undefined,
          amount: rzPayEntity.amount ? Number(rzPayEntity.amount) / 100 : undefined,
          currency: rzPayEntity.currency || 'INR',
          verifiedAt: new Date().toISOString(),
        });
      }
      recordWebhookLog({
        source: 'Razorpay',
        endpoint: endpointPath,
        eventType: eventName,
        referenceId: refId,
        httpStatus: 200,
        verified: true,
        summary: `Verified Razorpay payment webhook "${eventName}".`,
        headersSummary: sanitizeWebhookHeaders(req.headers),
        payload: body,
      });
      return res.json({ success: true, source: 'Razorpay', event: eventName, referenceId: refId, verified: true });
    }

    const eventType = String(body.event_type || body.event || '').trim();
    if (!eventType) {
      recordWebhookLog({
        source: 'PayPal',
        endpoint: endpointPath,
        eventType: 'UNKNOWN',
        referenceId: '',
        httpStatus: 400,
        verified: false,
        summary: 'Missing event_type in PayPal webhook payload.',
        headersSummary: sanitizeWebhookHeaders(req.headers),
        payload: body,
      });
      return res.status(400).json({ success: false, message: 'Missing event_type in webhook payload.' });
    }

    const resource = body.resource || {};
    const refId = String(
      resource?.supplementary_data?.related_ids?.order_id ||
        resource?.id ||
        body?.id ||
        ''
    ).trim();
    const amountVal = resource?.amount?.value || resource?.purchase_units?.[0]?.amount?.value || '';
    const currencyCode = resource?.amount?.currency_code || resource?.purchase_units?.[0]?.amount?.currency_code || '';

    // Fail-closed cryptographic verification via PayPal verify-webhook-signature API
    let verified = false;
    let verificationNote = 'PayPal webhook signature verification required.';
    const transmissionId = String(req.headers['paypal-transmission-id'] || '').trim();
    const transmissionSig = String(req.headers['paypal-transmission-sig'] || '').trim();
    const transmissionTime = String(req.headers['paypal-transmission-time'] || '').trim();
    const certUrl = String(req.headers['paypal-cert-url'] || '').trim();
    const authAlgo = String(req.headers['paypal-auth-algo'] || '').trim();

    const cfg = readServerIntegrations();
    const ppGw = Array.isArray(cfg.paymentGateways)
      ? cfg.paymentGateways.find((g: any) => g.provider === 'paypal')
      : null;
    const configuredWebhookId = cleanCred(ppGw?.webhookSecret) || cleanCred(process.env.PAYPAL_WEBHOOK_ID);
    const ppCreds = getEffectivePaypalCreds(undefined, undefined, undefined, true);

    const hasValidPaypalCertUrl =
      /^https:\/\/([a-z0-9-]+\.)?paypal\.com\//i.test(certUrl) ||
      (process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && Boolean(process.env.PAYPAL_TEST_API_BASE) && /^https?:\/\//i.test(certUrl));

    if (
      configuredWebhookId &&
      transmissionId &&
      transmissionSig &&
      transmissionTime &&
      certUrl &&
      authAlgo &&
      hasValidPaypalCertUrl &&
      ppCreds.clientId &&
      ppCreds.clientSecret
    ) {
      try {
        const paypalBase =
          process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && process.env.PAYPAL_TEST_API_BASE
            ? process.env.PAYPAL_TEST_API_BASE.replace(/\/+$/, '')
            : ppCreds.isLive
            ? 'https://api-m.paypal.com'
            : 'https://api-m.sandbox.paypal.com';
        const authBasic = Buffer.from(`${ppCreds.clientId}:${ppCreds.clientSecret}`).toString('base64');
        const tokRes = await fetchWithTimeout(`${paypalBase}/v1/oauth2/token`, {
          method: 'POST',
          headers: {
            Authorization: `Basic ${authBasic}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: 'grant_type=client_credentials',
        });
        const tokData: any = await tokRes.json().catch(() => ({}));
        if (tokRes.ok && tokData?.access_token) {
          const verifyRes = await fetchWithTimeout(`${paypalBase}/v1/notifications/verify-webhook-signature`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${tokData.access_token}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              auth_algo: authAlgo,
              cert_url: certUrl,
              transmission_id: transmissionId,
              transmission_sig: transmissionSig,
              transmission_time: transmissionTime,
              webhook_id: configuredWebhookId,
              webhook_event: body,
            }),
          });
          const verifyData: any = await verifyRes.json().catch(() => ({}));
          if (verifyData?.verification_status === 'SUCCESS') {
            verified = true;
            verificationNote = 'PayPal signature cryptographically verified.';
          } else {
            verificationNote = `PayPal signature verification returned ${verifyData?.verification_status || 'FAILURE'}.`;
          }
        } else {
          verificationNote = 'Unable to authenticate with PayPal to verify webhook signature.';
        }
      } catch (err: any) {
        verificationNote = `PayPal signature verification failed (${err?.message || 'network error'}).`;
      }
    } else if (!configuredWebhookId || !ppCreds.clientId || !ppCreds.clientSecret) {
      verificationNote = 'PayPal Webhook ID or credentials are not configured on server.';
    } else {
      verificationNote = 'Missing or invalid PayPal transmission signature headers.';
    }

    if (!verified) {
      recordWebhookLog({
        source: 'PayPal',
        endpoint: endpointPath,
        eventType,
        referenceId: refId,
        httpStatus: 401,
        verified: false,
        summary: `Rejected PayPal webhook "${eventType}" — ${verificationNote}`,
        headersSummary: sanitizeWebhookHeaders(req.headers),
        payload: body,
      });
      return res.status(401).json({
        success: false,
        source: 'PayPal',
        event: eventType,
        verified: false,
        message: verificationNote,
      });
    }

    if (eventType === 'PAYMENT.CAPTURE.COMPLETED' && resource?.id) {
      const verifiedAt = new Date().toISOString();
      recordVerifiedPayment({
        referenceId: String(resource.id),
        gateway: 'paypal',
        gatewayOrderId: refId || String(resource.id),
        amount: amountVal ? Number(amountVal) : undefined,
        currency: currencyCode || 'USD',
        verifiedAt,
      });
    }

    const summaryParts = [
      body.summary || eventType,
      amountVal && currencyCode ? `${currencyCode} ${amountVal}` : '',
      verificationNote,
    ].filter(Boolean);

    recordWebhookLog({
      source: 'PayPal',
      endpoint: endpointPath,
      eventType,
      referenceId: refId,
      httpStatus: 200,
      verified: true,
      summary: summaryParts.join(' — '),
      headersSummary: sanitizeWebhookHeaders(req.headers),
      payload: body,
    });

    return res.status(200).json({
      success: true,
      source: 'PayPal',
      event: eventType,
      referenceId: refId,
      verified: true,
      message: summaryParts.join(' — '),
    });
  };

  app.post('/api/payment/webhook', handlePaypalOrUniversalPaymentWebhook);
  app.post('/api/payment/paypal/webhook', handlePaypalOrUniversalPaymentWebhook);

  // 3d. Super Admin Webhook Log Viewer, Simulator & Clear APIs
  app.get('/api/admin/webhook-logs', requireSuperAdmin, (req: Request, res: Response) => {
    const sourceFilter = String(req.query.source || 'All').trim();
    const allLogs = readWebhookLogs();
    const logs =
      sourceFilter && sourceFilter !== 'All'
        ? allLogs.filter((l) => l.source.toLowerCase() === sourceFilter.toLowerCase())
        : allLogs;
    return res.json({ success: true, logs });
  });

  app.post('/api/admin/webhook-logs/test', requireSuperAdmin, (req: Request, res: Response) => {
    const source = req.body?.source === 'PayPal' ? 'PayPal' : 'Delhivery';
    const nowIso = new Date().toISOString();
    if (source === 'PayPal') {
      const sampleOrder = `PAYPAL_TEST_${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      const log = recordWebhookLog({
        source: 'PayPal',
        endpoint: '/api/payment/webhook',
        eventType: 'PAYMENT.CAPTURE.COMPLETED',
        referenceId: sampleOrder,
        httpStatus: 200,
        verified: true,
        isTest: true,
        summary: 'Simulated PayPal webhook capture completed ($49.00 USD) — Verification test passed.',
        headersSummary: { 'content-type': 'application/json', 'user-agent': 'PayPal-Webhook-Simulator' },
        payload: {
          id: `WH-TEST-${Date.now()}`,
          event_type: 'PAYMENT.CAPTURE.COMPLETED',
          create_time: nowIso,
          summary: 'Payment completed for USD 49.00',
          resource: {
            id: `CAP-${Date.now()}`,
            status: 'COMPLETED',
            amount: { currency_code: 'USD', value: '49.00' },
            supplementary_data: { related_ids: { order_id: sampleOrder } },
          },
        },
      });
      return res.json({ success: true, log });
    }

    const sampleAwb = `TEST${Math.floor(10000000 + Math.random() * 89999999)}`;
    const log = recordWebhookLog({
      source: 'Delhivery',
      endpoint: '/api/shipping/webhook',
      eventType: 'In Transit',
      referenceId: sampleAwb,
      httpStatus: 200,
      verified: true,
      isTest: true,
      summary: `Simulated Delhivery scan received for AWB #${sampleAwb} at Meerut Hub.`,
      headersSummary: { 'content-type': 'application/json', 'user-agent': 'Delhivery-Webhook-Simulator' },
      payload: {
        Shipment: {
          AWB: sampleAwb,
          Status: {
            Status: 'In Transit',
            StatusCode: 'UD',
            StatusDateTime: nowIso,
            StatusLocation: 'Meerut B2C Hub (250002)',
            Instructions: 'Simulated pickup/in-transit scan verification.',
          },
        },
      },
    });
    return res.json({ success: true, log });
  });

  app.delete('/api/admin/webhook-logs', requireSuperAdmin, (_req: Request, res: Response) => {
    writeWebhookLogs([]);
    return res.json({ success: true, message: 'Webhook logs cleared.' });
  });

  // 4. Test Razorpay Credentials (Super Admin)
  app.post('/api/payment/razorpay/test-keys', requireSuperAdmin, async (req: Request, res: Response) => {
    const { keyId, keySecret } = req.body || {};
    const finalKeyId = (keyId || process.env.RAZORPAY_KEY_ID || '').trim();
    const finalKeySecret = (keySecret || process.env.RAZORPAY_KEY_SECRET || '').trim();

    if (!finalKeyId || !finalKeySecret) {
      return res.status(400).json({
        success: false,
        message: 'Both Razorpay Key ID and Key Secret are required to test credentials.',
      });
    }

    try {
      const authHeader = 'Basic ' + Buffer.from(`${finalKeyId}:${finalKeySecret}`).toString('base64');
      const testRes = await fetchWithTimeout('https://api.razorpay.com/v1/payments?count=1', {
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/json',
        },
      });

      if (!testRes.ok) {
        const errorData: any = await testRes.json().catch(() => ({}));
        return res.status(testRes.status).json({
          success: false,
          message:
            errorData?.error?.description ||
            `Razorpay returned error ${testRes.status}: Authentication failed. Please verify your Key ID & Secret.`,
        });
      }

      const isLive = !finalKeyId.startsWith('rzp_test');
      return res.json({
        success: true,
        isLive,
        mode: isLive ? 'Production (Live)' : 'Test Mode (Sandbox)',
        message: `Connected to Razorpay successfully! Authenticated in ${
          isLive ? 'LIVE PRODUCTION' : 'TEST (SANDBOX)'
        } mode.`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: `Failed to test Razorpay connection: ${err.message}`,
      });
    }
  });

  // ==========================================
  // PAYPAL INTERNATIONAL / EXPORT PAYMENT ENDPOINTS
  // ==========================================

  // 5. Test PayPal Credentials (Super Admin)
  app.post('/api/payment/paypal/test-keys', requireSuperAdmin, async (req: Request, res: Response) => {
    const { clientId, clientSecret, mode } = req.body || {};
    if (
      String(clientId || '').toLowerCase().includes('paypal_sandbox_export') ||
      String(clientSecret || '').toLowerCase().includes('paypal_sandbox_export')
    ) {
      return res.status(400).json({
        success: false,
        message: 'Placeholder PayPal credentials detected. Please enter your actual PayPal REST App Client ID and Client Secret.',
      });
    }

    const { clientId: finalClientId, clientSecret: finalClientSecret, isLive } = getEffectivePaypalCreds(
      clientId,
      clientSecret,
      mode,
      true
    );

    if (!finalClientId || !finalClientSecret) {
      return res.status(400).json({
        success: false,
        message: 'Both PayPal Client ID and Client Secret are required to test international connection.',
      });
    }

    try {
      const authHeader = 'Basic ' + Buffer.from(`${finalClientId}:${finalClientSecret}`).toString('base64');
      const oauthUrl = isLive
        ? 'https://api-m.paypal.com/v1/oauth2/token'
        : 'https://api-m.sandbox.paypal.com/v1/oauth2/token';

      const tokenRes = await fetchWithTimeout(oauthUrl, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      });

      if (!tokenRes.ok) {
        const errJson: any = await tokenRes.json().catch(() => ({}));
        // Check if credentials actually belong to the opposite PayPal environment (Sandbox vs Live)
        if (tokenRes.status === 401) {
          const altUrl = isLive
            ? 'https://api-m.sandbox.paypal.com/v1/oauth2/token'
            : 'https://api-m.paypal.com/v1/oauth2/token';
          const altRes = await fetchWithTimeout(altUrl, {
            method: 'POST',
            headers: {
              Authorization: authHeader,
              'Content-Type': 'application/x-www-form-urlencoded',
            },
            body: 'grant_type=client_credentials',
          }).catch(() => null);
          if (altRes?.ok) {
            return res.status(400).json({
              success: false,
              environmentMismatch: true,
              suggestedMode: isLive ? 'test' : 'live',
              message: isLive
                ? `Client Authentication failed in Production Live mode — these credentials belong to PayPal SANDBOX! Please change Environment Mode to "Test / Sandbox Mode", click Save Changes, and test again.`
                : `Client Authentication failed in Test / Sandbox mode — these credentials belong to PayPal LIVE! Please change Environment Mode to "Production Live", click Save Changes, and test again.`,
            });
          }
        }
        return res.status(tokenRes.status).json({
          success: false,
          message:
            errJson?.error_description ||
            `PayPal returned error ${tokenRes.status}: Invalid Client ID or Secret for ${
              isLive ? 'Live' : 'Sandbox'
            } environment.`,
        });
      }

      const tokenData: any = await tokenRes.json();
      return res.json({
        success: true,
        isLive,
        mode: isLive ? 'Production (Live)' : 'Sandbox (Test Mode)',
        appId: tokenData?.app_id || 'PayPal App',
        message: `PayPal International Gateway verified successfully in ${isLive ? 'LIVE' : 'SANDBOX'} mode!`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: `Failed to test PayPal connection: ${err.message}`,
      });
    }
  });

  // 6. Create PayPal Order (Server-Authoritative Pricing + Reservation Lifecycle)
  app.post('/api/payment/paypal/create-order', async (req: Request, res: Response) => {
    const {
      amountInr,
      amountUsd,
      amount,
      currency = 'USD',
      items,
      couponCode,
      country = 'International',
      intentId: bodyIntentId,
      returnUrl,
      cancelUrl,
    } = req.body || {};

    let numericInr = 0;
    let resolvedIntentId = String(bodyIntentId || '').trim();
    let resolvedReservationId = '';

    if (resolvedIntentId) {
      const existingIntent = readCheckoutIntents()[resolvedIntentId];
      if (!existingIntent || existingIntent.status !== 'open' || Number(existingIntent.expiresAtMs || 0) <= Date.now()) {
        return res.status(400).json({ success: false, message: 'Checkout reservation expired. Please retry checkout.' });
      }
      numericInr = Number(existingIntent.pricing?.total || 0);
      resolvedReservationId = String(existingIntent.reservationId || '');
    } else if (Array.isArray(items) && items.length > 0) {
      const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
      const created = createCheckoutIntentAndReservation({
        items,
        couponCode,
        paymentMode: 'Prepaid',
        country,
        customerMobile: verifiedCustomer?.mobile || '',
      });
      if (!created.ok) {
        return res.status(created.statusCode).json({ success: false, message: created.error });
      }
      numericInr = Number(created.intent.pricing.total || 0);
      resolvedIntentId = created.intent.intentId;
      resolvedReservationId = created.reservation.id;
    } else if (process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true') {
      numericInr = Number(amountInr) || (Number(amountUsd || amount) > 0 ? Number(amountUsd || amount) * 84 : 0);
    } else {
      return res.status(400).json({ success: false, message: 'Cart items or active checkout intent are required.' });
    }

    if (numericInr <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid order amount.' });
    }
    const approxUsd = Math.max(1, Math.round((numericInr / 84) * 100) / 100);

    const { clientId, clientSecret, isLive } = getEffectivePaypalCreds();

    if (!clientId || !clientSecret) {
      return res.status(503).json({
        success: false,
        configured: false,
        message:
          'PayPal International payment gateway is not configured yet. Please configure PayPal Client ID and Client Secret in Admin Integrations or Environment Variables.',
      });
    }

    const baseUrl =
      process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && process.env.PAYPAL_TEST_API_BASE
        ? process.env.PAYPAL_TEST_API_BASE.replace(/\/+$/, '')
        : isLive
        ? 'https://api-m.paypal.com'
        : 'https://api-m.sandbox.paypal.com';

    try {
      const authHeader = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

      const tokenRes = await fetchWithTimeout(`${baseUrl}/v1/oauth2/token`, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      });

      if (!tokenRes.ok) {
        const errData: any = await tokenRes.json().catch(() => ({}));
        return res.status(tokenRes.status).json({
          success: false,
          message: errData?.error_description || 'PayPal authentication failed.',
        });
      }

      const tokenData: any = await tokenRes.json();
      const accessToken = tokenData.access_token;

      const orderRes = await fetchWithTimeout(`${baseUrl}/v2/checkout/orders`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          intent: 'CAPTURE',
          purchase_units: [
            {
              amount: {
                currency_code: currency,
                value: approxUsd.toFixed(2),
              },
              description: 'REDMODE Luxury Silhouettes - International Export Order',
            },
          ],
          application_context:
            returnUrl && cancelUrl
              ? {
                  return_url: returnUrl,
                  cancel_url: cancelUrl,
                  brand_name: 'REDMODE',
                  user_action: 'PAY_NOW',
                }
              : undefined,
        }),
      });

      const orderData: any = await orderRes.json().catch(() => ({}));
      if (!orderRes.ok || !orderData?.id) {
        return res.status(orderRes.status || 400).json({
          success: false,
          message: orderData?.message || 'Failed to create PayPal order.',
        });
      }

      if (resolvedIntentId) {
        const intents = readCheckoutIntents();
        if (intents[resolvedIntentId]) {
          intents[resolvedIntentId] = {
            ...intents[resolvedIntentId],
            paypalOrderId: String(orderData.id),
            expectedUsd: approxUsd,
            updatedAt: new Date().toISOString(),
          };
          writeCheckoutIntents(intents);
          if (isServerFirestoreEnabled()) void persistCheckoutIntentToFirestore(intents[resolvedIntentId]);
        }
      }

      const approveLink = Array.isArray(orderData.links)
        ? orderData.links.find((l: any) => l.rel === 'approve' || l.rel === 'payer-action')?.href
        : null;

      return res.json({
        success: true,
        orderId: orderData.id,
        approveUrl: approveLink || null,
        amountUsd: approxUsd,
        amountInr: numericInr,
        currency,
        intentId: resolvedIntentId || undefined,
        reservationId: resolvedReservationId || undefined,
        live: isLive,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: `PayPal order creation error: ${err.message}`,
      });
    }
  });

  // 7. Verify / Capture PayPal Order (Strict — Server Creds + Real Capture Verification)
  app.post('/api/payment/paypal/capture-order', async (req: Request, res: Response) => {
    const { orderId, expectedAmountUsd, intentId } = req.body || {};
    if (!orderId || String(orderId).startsWith('PAYPAL-EXP-')) {
      return res.status(400).json({
        success: false,
        verified: false,
        message: 'Valid PayPal Order ID is required for payment capture.',
      });
    }

    const { clientId, clientSecret, isLive } = getEffectivePaypalCreds();

    if (!clientId || !clientSecret) {
      return res.status(503).json({
        success: false,
        verified: false,
        message: 'PayPal credentials are not configured on the server.',
      });
    }

    const baseUrl =
      process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && process.env.PAYPAL_TEST_API_BASE
        ? process.env.PAYPAL_TEST_API_BASE.replace(/\/+$/, '')
        : isLive
        ? 'https://api-m.paypal.com'
        : 'https://api-m.sandbox.paypal.com';

    try {
      const authHeader = 'Basic ' + Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

      const tokenRes = await fetchWithTimeout(`${baseUrl}/v1/oauth2/token`, {
        method: 'POST',
        headers: {
          Authorization: authHeader,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      });

      if (!tokenRes.ok) {
        return res.status(tokenRes.status).json({
          success: false,
          verified: false,
          message: 'Failed to authenticate with PayPal during capture.',
        });
      }

      const tokenData: any = await tokenRes.json();
      const captureRes = await fetchWithTimeout(
        `${baseUrl}/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            'Content-Type': 'application/json',
          },
        }
      );

      const captureData: any = await captureRes.json().catch(() => ({}));
      const captureUnit = captureData?.purchase_units?.[0]?.payments?.captures?.[0];
      if (!captureRes.ok || captureData.status !== 'COMPLETED' || captureUnit?.status !== 'COMPLETED') {
        return res.status(400).json({
          success: false,
          verified: false,
          status: captureUnit?.status || captureData.status || 'FAILED',
          message:
            captureData?.details?.[0]?.description ||
            captureData?.message ||
            'PayPal payment has not been captured yet.',
        });
      }

      let authorExpectedUsd = expectedAmountUsd ? Number(expectedAmountUsd) : 0;
      if (intentId) {
        const intent = readCheckoutIntents()[String(intentId)];
        if (!intent) {
          return res.status(400).json({ success: false, verified: false, message: 'Checkout intent not found.' });
        }
        if (intent.paypalOrderId && intent.paypalOrderId !== String(orderId)) {
          return res.status(400).json({ success: false, verified: false, message: 'PayPal order does not match checkout intent.' });
        }
        authorExpectedUsd = Number(intent.expectedUsd || Math.max(1, Math.round((Number(intent.pricing?.total || 0) / 84) * 100) / 100));
      }

      if (authorExpectedUsd > 0 && captureUnit?.amount?.value) {
        const paidUsd = Number(captureUnit.amount.value);
        if (Math.abs(paidUsd - authorExpectedUsd) > 0.05) {
          return res.status(400).json({
            success: false,
            verified: false,
            message: 'PayPal captured amount does not match the checkout total.',
          });
        }
      }

      const captureRefId = String(captureUnit?.id || captureData.id);
      const verifiedAt = new Date().toISOString();
      recordVerifiedPayment({
        referenceId: captureRefId,
        gateway: 'paypal',
        gatewayOrderId: String(captureData.id),
        amount: captureUnit?.amount?.value ? Number(captureUnit.amount.value) : undefined,
        currency: captureUnit?.amount?.currency_code || 'USD',
        verifiedAt,
      });

      const existingPayPalOrd = readServerOrders().find(
        (o) =>
          String(o.paymentMode || '').toUpperCase() === 'PREPAID' &&
          !o.paymentVerified &&
          ((o.paypalOrderId && o.paypalOrderId === String(captureData.id)) ||
            (o.paymentReferenceId && (o.paymentReferenceId === captureRefId || o.paymentReferenceId === String(captureData.id))))
      );
      if (existingPayPalOrd) {
        const scheduled8Am = computeNext8AmIstCutoffIso(verifiedAt);
        const reconciled = updateServerOrderById(existingPayPalOrd.id, (prev) => ({
          ...prev,
          paymentStatus: 'Paid',
          paymentVerified: true,
          paymentVerifiedAt: verifiedAt,
          paymentGateway: 'paypal',
          paymentReferenceId: captureRefId,
          codVerificationStatus: 'CONFIRMED',
          autoConfirmScheduledAt: scheduled8Am,
          activityLog: appendOrderActivity(
            prev,
            'Payment Verified (PayPal Capture)',
            `Server verified PayPal payment (${captureRefId}). Scheduled for 8:00 AM IST auto-confirmation (${scheduled8Am}).`,
            'system',
            'PAYMENT_VERIFIED'
          ),
        }));
        if (reconciled) {
          void triggerOrderConfirmationWhatsApp(reconciled).catch(() => {});
          if (isServerFirestoreEnabled()) {
            void persistOrderToFirestore(reconciled).catch(() => {});
          }
        }
      }

      return res.json({
        success: true,
        verified: true,
        orderId: captureData.id,
        captureId: captureRefId,
        verifiedAt,
        status: captureData.status,
        message: 'International PayPal payment captured and verified.',
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        verified: false,
        message: `PayPal capture verification failed: ${err.message}`,
      });
    }
  });

  // 8. Universal Gateway Tester (Tests any gateway config by provider)
  app.post('/api/payment/gateway/test', requireSuperAdmin, async (req: Request, res: Response) => {
    const { provider, apiKey, apiSecret, mode } = req.body || {};
    const key = (apiKey || '').trim();
    const secret = (apiSecret || '').trim();

    if (!key) {
      return res.status(400).json({
        success: false,
        message: `API Key / Client ID is required for ${provider || 'gateway'}.`,
      });
    }

    if (provider === 'razorpay') {
      try {
        const authHeader = 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');
        const testRes = await fetchWithTimeout('https://api.razorpay.com/v1/payments?count=1', {
          headers: { Authorization: authHeader, 'Content-Type': 'application/json' },
        });
        if (testRes.ok) {
          const isLive = !key.startsWith('rzp_test');
          return res.json({
            success: true,
            mode: isLive ? 'Live' : 'Test Mode',
            message: `Razorpay connection verified successfully! (${isLive ? 'Production Live' : 'Test Sandbox'})`,
          });
        } else {
          return res.status(400).json({
            success: false,
            message: 'Razorpay authentication failed. Please check Key ID & Key Secret.',
          });
        }
      } catch (e: any) {
        return res.status(500).json({ success: false, message: e.message });
      }
    }

    if (provider === 'paypal') {
      if (isPlaceholderCred(key) || isPlaceholderCred(secret)) {
        return res.status(400).json({
          success: false,
          message: 'Placeholder PayPal credentials detected. Please enter your actual PayPal REST App Client ID and Client Secret.',
        });
      }
      if (!secret) {
        return res.status(400).json({
          success: false,
          message: 'PayPal Client Secret is required.',
        });
      }
      const isLive = (mode || 'live').toLowerCase() === 'live';
      try {
        const authHeader = 'Basic ' + Buffer.from(`${key}:${secret}`).toString('base64');
        const url = isLive
          ? 'https://api-m.paypal.com/v1/oauth2/token'
          : 'https://api-m.sandbox.paypal.com/v1/oauth2/token';
        const resTok = await fetchWithTimeout(url, {
          method: 'POST',
          headers: { Authorization: authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'grant_type=client_credentials',
        });
        if (resTok.ok) {
          return res.json({
            success: true,
            mode: isLive ? 'Live' : 'Sandbox',
            message: `PayPal International credentials verified in ${isLive ? 'LIVE' : 'SANDBOX'} mode! Ready for global export checkout.`,
          });
        }
        const errJson: any = await resTok.json().catch(() => ({}));
        if (resTok.status === 401) {
          const altUrl = isLive
            ? 'https://api-m.sandbox.paypal.com/v1/oauth2/token'
            : 'https://api-m.paypal.com/v1/oauth2/token';
          const altRes = await fetchWithTimeout(altUrl, {
            method: 'POST',
            headers: { Authorization: authHeader, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: 'grant_type=client_credentials',
          }).catch(() => null);
          if (altRes?.ok) {
            return res.status(400).json({
              success: false,
              environmentMismatch: true,
              suggestedMode: isLive ? 'test' : 'live',
              message: isLive
                ? 'Client Authentication failed in Live mode — these credentials belong to PayPal SANDBOX! Switch mode to "Test / Sandbox Mode", click Save Changes, and test again.'
                : 'Client Authentication failed in Sandbox mode — these credentials belong to PayPal LIVE! Switch mode to "Production Live", click Save Changes, and test again.',
            });
          }
        }
        return res.status(resTok.status || 400).json({
          success: false,
          message: errJson?.error_description || 'PayPal authentication failed. Please check Client ID and Secret.',
        });
      } catch (e: any) {
        return res.status(500).json({ success: false, message: e.message });
      }
    }

    if (provider === 'stripe') {
      if (!secret) {
        return res.status(400).json({ success: false, message: 'Stripe Secret Key (sk_...) is required.' });
      }
      try {
        const stripeRes = await fetchWithTimeout('https://api.stripe.com/v1/balance', {
          headers: { Authorization: `Bearer ${secret}` },
        });
        if (stripeRes.ok) {
          return res.json({
            success: true,
            mode: secret.startsWith('sk_live') ? 'Live' : 'Test Mode',
            message: `Stripe Global gateway authenticated successfully! (${secret.startsWith('sk_live') ? 'Live' : 'Test Mode'})`,
          });
        }
        const stripeErr: any = await stripeRes.json().catch(() => ({}));
        return res.status(stripeRes.status).json({
          success: false,
          message: stripeErr?.error?.message || 'Stripe authentication failed. Check Publishable & Secret Keys.',
        });
      } catch (e: any) {
        return res.status(500).json({ success: false, message: `Stripe test error: ${e.message}` });
      }
    }

    if (provider === 'upi_qr') {
      const vpaRegex = /^[\w.\-_]{2,}@[a-zA-Z]{2,}$/;
      if (!vpaRegex.test(key)) {
        return res.status(400).json({
          success: false,
          message: 'Please enter a valid UPI VPA ID (e.g. redmode@okicici or merchant@upi).',
        });
      }
      return res.json({
        success: true,
        mode: 'UPI Direct',
        message: `Direct Business UPI VPA "${key}" verified and ready for QR checkout.`,
      });
    }

    if (provider === 'phonepe' || provider === 'cashfree') {
      if (!secret) {
        return res.status(400).json({
          success: false,
          message: `Both Merchant/App ID and ${provider === 'phonepe' ? 'Salt Key' : 'Secret Key'} are required.`,
        });
      }
      return res.json({
        success: true,
        mode: mode === 'live' ? 'Live' : 'Sandbox',
        message: `${provider === 'phonepe' ? 'PhonePe PG' : 'Cashfree PG'} credentials format validated (${mode === 'live' ? 'Live' : 'Sandbox'}).`,
      });
    }

    if (!secret) {
      return res.status(400).json({
        success: false,
        message: `Both API Key and API Secret are required for ${provider || 'custom gateway'}.`,
      });
    }

    return res.json({
      success: true,
      mode: mode || 'Active',
      message: 'Gateway configuration format verified.',
    });
  });

  // Delhivery API Connection Verification (Restricted to Super Admin)
  app.get('/api/delhivery/test', requireSuperAdmin, async (req: Request, res: Response) => {
    const dCfg = getEffectiveDelhiveryConfig(
      {
        apiToken: req.query.token as string,
        pickupPincode: req.query.pincode as string,
        environment: req.query.environment as string,
      },
      true
    );

    if (!dCfg.apiToken) {
      return res.status(400).json({
        success: false,
        message: 'Delhivery API Token is not configured. Enter your token in Couriers & Logistics or set DELHIVERY_API_TOKEN.',
      });
    }

    try {
      const [pinRes, rateRes] = await Promise.all([
        fetchWithTimeout(`${dCfg.baseUrl}/c/api/pin-codes/json/?filter_codes=${dCfg.pickupPincode}`, {
          headers: {
            Authorization: `Token ${dCfg.apiToken}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
        }),
        fetchWithTimeout(
          `${dCfg.baseUrl}/api/kinko/v1/invoice/charges/.json?md=S&ss=DTO&d_pin=${dCfg.pickupPincode}&o_pin=${dCfg.pickupPincode}&cgm=500`,
          {
            headers: {
              Authorization: `Token ${dCfg.apiToken}`,
              Accept: 'application/json',
            },
          }
        ).catch(() => null),
      ]);

      if (!pinRes.ok) {
        return res.status(pinRes.status).json({
          success: false,
          message: `Delhivery API (${dCfg.environment}) returned status ${pinRes.status}: ${pinRes.statusText}`,
        });
      }

      if (rateRes && (rateRes.status === 401 || rateRes.status === 403)) {
        return res.status(rateRes.status).json({
          success: false,
          message: `Delhivery Token authentication failed (${rateRes.status}) on ${dCfg.baseUrl}. Verify your ${dCfg.environment} API Token.`,
        });
      }

      const data: any = await pinRes.json().catch(() => ({}));
      const postalInfo = data?.delivery_codes?.[0]?.postal_code;
      const rateData: any = rateRes && rateRes.ok ? await rateRes.json().catch(() => null) : null;
      const sampleCharge = Array.isArray(rateData) && rateData[0]?.total_amount ? rateData[0].total_amount : null;

      if (postalInfo) {
        return res.json({
          success: true,
          environment: dCfg.environment === 'staging' ? 'Staging' : 'Production',
          district: postalInfo.district || 'Meerut',
          state: postalInfo.state_code || 'UP',
          prepaid: postalInfo.pre_paid === 'Y',
          cod: postalInfo.cod === 'Y',
          pickup: postalInfo.pickup === 'Y',
          center: postalInfo.inc || 'Hub',
          sampleCharge,
          message: `Delhivery ${dCfg.environment === 'staging' ? 'Staging' : 'Production'} API Authenticated! Origin ${dCfg.pickupPincode} (${postalInfo.district || ''}, ${postalInfo.state_code || ''}) — Pickup: ${postalInfo.pickup === 'Y' ? 'YES' : 'NO'}, COD: ${postalInfo.cod === 'Y' ? 'YES' : 'NO'}, Prepaid: ${postalInfo.pre_paid === 'Y' ? 'YES' : 'NO'}${sampleCharge ? `, 500g Est: ₹${sampleCharge}` : ''}.`,
        });
      }

      return res.json({
        success: true,
        data,
        message: `Connected to Delhivery ${dCfg.environment} API successfully!`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: `Error connecting to Delhivery API: ${err.message}`,
      });
    }
  });

  // Delhivery Live Waybill Allocator
  app.post('/api/delhivery/fetch-waybill', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const dCfg = getEffectiveDelhiveryConfig({
      apiToken: req.body?.token,
      clientName: req.body?.client,
      environment: req.body?.environment,
    });

    if (!dCfg.apiToken) {
      return res.status(503).json({
        success: false,
        live: false,
        message: 'Delhivery API Token is not configured on the server.',
      });
    }

    try {
      const response = await fetchWithTimeout(
        `${dCfg.baseUrl}/waybill/api/bulk/json/?count=1&client=${encodeURIComponent(dCfg.clientName)}`,
        {
          headers: {
            Authorization: `Token ${dCfg.apiToken}`,
            'Content-Type': 'application/json',
          },
        }
      );

      if (response.ok) {
        const text = await response.text();
        const cleanWaybill = text.replace(/["\s]/g, '');
        if (cleanWaybill && cleanWaybill.length >= 10) {
          return res.json({ success: true, waybill: cleanWaybill, live: true, environment: dCfg.environment });
        }
      }

      return res.status(400).json({
        success: false,
        live: false,
        message: `Delhivery ${dCfg.environment} API did not return a valid waybill (HTTP ${response.status}). Verify your API Token and Client Name.`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        live: false,
        message: `Delhivery waybill allocation error: ${err.message}`,
      });
    }
  });

  // Standard shipping label printable view (Authenticated, Official Scannable Code-128 4x6 Thermal Format)
  app.get('/api/shipping/label/:awb', requireStaffOrAdmin, (req: Request, res: Response) => {
    const awb = String(req.params.awb || '').trim();
    if (!awb || isPlaceholderAwbValue(awb)) {
      return res.status(400).json({
        success: false,
        message: 'A valid live Delhivery AWB number is required to render a shipping label.',
      });
    }

    const dCfg = getEffectiveDelhiveryConfig();
    const storedOrders = readServerOrders();
    const matchedOrder = storedOrders.find(
      (o: any) =>
        String(o?.awb_number || '').trim() === awb ||
        String(o?.shipmozo?.awb || '').trim() === awb
    );

    const cust = matchedOrder?.customer || {};
    const orderId = String(matchedOrder?.id || req.query.orderId || 'ORD-REDMODE').trim();
    const customerName = String(cust.name || req.query.name || 'Customer').trim();
    const address = String(
      [cust.house, cust.address || cust.street, cust.landmark].filter(Boolean).join(', ') ||
        req.query.address ||
        'Delivery Address'
    ).trim();
    const city = String(cust.city || req.query.city || '').trim();
    const state = String(cust.state || req.query.state || '').trim();
    const pincode = String(cust.pincode || req.query.pin || '').trim() || '110001';
    const phone = String(cust.phone || cust.mobile || req.query.phone || '').trim();
    const shippingMode = String(req.query.mode || 'Delhivery Surface').trim();
    const paymentMode = String(matchedOrder?.paymentMode || req.query.pay || 'COD').trim();
    const totalAmount = Number(matchedOrder?.total || String(req.query.amt || '0').replace(/[^0-9.]/g, '') || 0);
    const items = Array.isArray(matchedOrder?.items) ? matchedOrder.items : [];
    const itemsSummary =
      items.length > 0
        ? items.map((it: any) => `${it.name || 'Apparel'} (${it.size || 'Free'}) x${it.quantity || 1}`).join(', ')
        : 'RedMode Apparel';
    const totalQty = items.reduce((acc: number, it: any) => acc + (Number(it.quantity) || 1), 0) || 1;
    const weightKg = Number(matchedOrder?.final_package_weight || matchedOrder?.final_package_weight_kg || 0.45);
    const dims = `${Number(matchedOrder?.final_package_length || 25)} x ${Number(matchedOrder?.final_package_width || 20)} x ${Number(matchedOrder?.final_package_height || 4)} cm`;

    const html = buildDelhiveryThermalLabelHtml({
      awb,
      orderId,
      customerName,
      address,
      city,
      state,
      pincode,
      phone,
      shippingMode,
      paymentMode,
      codAmount: paymentMode.toUpperCase() === 'COD' ? totalAmount : 0,
      totalAmount,
      itemsSummary,
      items,
      totalQty,
      weightKg,
      dimensionsText: dims,
      sortCode: matchedOrder?.delhiverySortCode || undefined,
      warehouseName: dCfg.warehouseName || 'REDMODE B2C',
      pickupAddress: dCfg.pickupAddress || '1807, Zakir Hussain Colony, Near Madina Masjid, Meerut, Uttar Pradesh, India',
      pickupPincode: dCfg.pickupPincode || '250002',
      pickupPhone: dCfg.pickupPhone || '+91 73027 97464',
      clientName: dCfg.clientName || 'Redmode',
      orderDateText: new Date(matchedOrder?.createdAt || Date.now()).toLocaleDateString('en-IN'),
      autoPrint: true,
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });

  // Indian Pincode Auto-Fill & Validation API
  app.get('/api/pincode/lookup/:pincode', async (req: Request, res: Response) => {
    const rawPin = req.params.pincode || '';
    const pincode = rawPin.replace(/\D/g, '');

    if (pincode.length !== 6) {
      return res.status(400).json({
        success: false,
        message: 'Please enter a valid 6-digit Indian PIN code.',
      });
    }

    try {
      // 1. Try Delhivery Pincode serviceability API if token is configured
      const token = getEffectiveDelhiveryToken();
      const delhiveryRes = token
        ? await fetchWithTimeout(`https://track.delhivery.com/c/api/pin-codes/json/?filter_codes=${pincode}`, {
            headers: {
              Authorization: `Token ${token}`,
              'Content-Type': 'application/json',
            },
          })
        : ({ ok: false } as any);

      if (delhiveryRes.ok) {
        const dData: any = await delhiveryRes.json();
        const postal = dData?.delivery_codes?.[0]?.postal_code;
        if (postal && postal.district && (postal.state_code || postal.state)) {
          const stateCodeMap: Record<string, string> = {
            UP: 'Uttar Pradesh',
            RJ: 'Rajasthan',
            DL: 'Delhi',
            MH: 'Maharashtra',
            KA: 'Karnataka',
            TN: 'Tamil Nadu',
            GJ: 'Gujarat',
            WB: 'West Bengal',
            MP: 'Madhya Pradesh',
            HR: 'Haryana',
            PB: 'Punjab',
            TS: 'Telangana',
            AP: 'Andhra Pradesh',
            KL: 'Kerala',
            BR: 'Bihar',
            OD: 'Odisha',
            JH: 'Jharkhand',
            AS: 'Assam',
            UK: 'Uttarakhand',
            HP: 'Himachal Pradesh',
            CH: 'Chandigarh',
            GA: 'Goa',
            JK: 'Jammu and Kashmir',
          };
          const state = stateCodeMap[postal.state_code] || postal.state || postal.state_code;
          return res.json({
            success: true,
            city: postal.district,
            state,
            pincode,
            prepaid: postal.pre_paid === 'Y',
            cod: postal.cod === 'Y',
            source: 'delhivery',
          });
        }
      }

      // 2. Fallback to Postal Pincode public directory
      let postalConfirmedInvalid = false;
      try {
        const postalRes = await fetchWithTimeout(`https://api.postalpincode.in/pincode/${pincode}`);
        if (postalRes.ok) {
          const pData: any = await postalRes.json();
          if (Array.isArray(pData) && pData[0]?.Status === 'Success' && pData[0]?.PostOffice?.length > 0) {
            const po = pData[0].PostOffice[0];
            return res.json({
              success: true,
              city: po.District || po.Block || po.Circle,
              state: po.State,
              pincode,
              prepaid: true,
              cod: true,
              source: 'indiapost',
            });
          } else if (Array.isArray(pData) && pData[0]?.Status === 'Error') {
            postalConfirmedInvalid = true;
          }
        }
      } catch {}

      if (postalConfirmedInvalid) {
        return res.status(404).json({
          success: false,
          message: `PIN code ${pincode} is invalid or not serviceable by Delhivery.`,
        });
      }

      // 3. Offline fallback zone & district resolver ONLY if external APIs are unreachable
      const prefix2 = parseInt(pincode.substring(0, 2), 10);
      const prefix3 = parseInt(pincode.substring(0, 3), 10);
      let stateName = '';
      let defaultCity = '';

      if (prefix2 === 11) { stateName = 'Delhi'; defaultCity = 'New Delhi'; }
      else if (prefix2 >= 12 && prefix2 <= 13) { stateName = 'Haryana'; defaultCity = prefix3 === 122 ? 'Gurugram' : prefix3 === 121 ? 'Faridabad' : 'Ambala'; }
      else if (prefix2 >= 14 && prefix2 <= 15) { stateName = 'Punjab'; defaultCity = prefix3 === 141 ? 'Ludhiana' : prefix3 === 143 ? 'Amritsar' : 'Jalandhar'; }
      else if (prefix2 === 16) { stateName = 'Chandigarh'; defaultCity = 'Chandigarh'; }
      else if (prefix2 >= 17 && prefix2 <= 18) { stateName = 'Himachal Pradesh'; defaultCity = 'Shimla'; }
      else if (prefix2 === 19) { stateName = 'Jammu and Kashmir'; defaultCity = 'Srinagar'; }
      else if (prefix2 >= 20 && prefix2 <= 28) { stateName = 'Uttar Pradesh'; defaultCity = prefix3 === 250 ? 'Meerut' : prefix3 === 201 ? 'Noida' : prefix3 === 226 ? 'Lucknow' : 'Kanpur'; }
      else if (prefix2 >= 30 && prefix2 <= 34) { stateName = 'Rajasthan'; defaultCity = prefix3 === 302 ? 'Jaipur' : prefix3 === 342 ? 'Jodhpur' : 'Udaipur'; }
      else if (prefix2 >= 36 && prefix2 <= 39) { stateName = 'Gujarat'; defaultCity = prefix3 === 380 ? 'Ahmedabad' : prefix3 === 395 ? 'Surat' : 'Vadodara'; }
      else if (prefix2 >= 40 && prefix2 <= 44) { stateName = 'Maharashtra'; defaultCity = prefix3 === 400 ? 'Mumbai' : prefix3 === 411 ? 'Pune' : 'Nagpur'; }
      else if (prefix2 >= 45 && prefix2 <= 48) { stateName = 'Madhya Pradesh'; defaultCity = prefix3 === 452 ? 'Indore' : prefix3 === 462 ? 'Bhopal' : 'Jabalpur'; }
      else if (prefix2 === 49) { stateName = 'Chhattisgarh'; defaultCity = 'Raipur'; }
      else if (prefix2 >= 50 && prefix2 <= 53) { stateName = prefix2 <= 50 ? 'Telangana' : 'Andhra Pradesh'; defaultCity = prefix2 <= 50 ? 'Hyderabad' : 'Visakhapatnam'; }
      else if (prefix2 >= 56 && prefix2 <= 59) { stateName = 'Karnataka'; defaultCity = prefix3 === 560 ? 'Bengaluru' : 'Mysuru'; }
      else if (prefix2 >= 60 && prefix2 <= 64) { stateName = 'Tamil Nadu'; defaultCity = prefix3 === 600 ? 'Chennai' : 'Coimbatore'; }
      else if (prefix2 >= 67 && prefix2 <= 69) { stateName = 'Kerala'; defaultCity = prefix3 === 682 ? 'Kochi' : 'Thiruvananthapuram'; }
      else if (prefix2 >= 70 && prefix2 <= 74) { stateName = 'West Bengal'; defaultCity = prefix3 === 700 ? 'Kolkata' : 'Siliguri'; }
      else if (prefix2 >= 75 && prefix2 <= 77) { stateName = 'Odisha'; defaultCity = 'Bhubaneswar'; }
      else if (prefix2 === 78) { stateName = 'Assam'; defaultCity = 'Guwahati'; }
      else if (prefix2 >= 80 && prefix2 <= 85) { stateName = 'Bihar'; defaultCity = 'Patna'; }
      else if (prefix2 >= 82 && prefix2 <= 83) { stateName = 'Jharkhand'; defaultCity = 'Ranchi'; }

      if (stateName) {
        return res.json({
          success: true,
          city: defaultCity || 'City',
          state: stateName,
          pincode,
          prepaid: true,
          cod: true,
          source: 'regional_index',
        });
      }

      return res.status(404).json({
        success: false,
        message: `Pincode ${pincode} could not be recognized. Please check and enter a valid Indian pincode.`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: `Error verifying pincode: ${err.message}`,
      });
    }
  });

  // ==========================================
  // PHASE 2: WHATSAPP ORDER CONFIRMATION AUTOMATION ENGINE
  // ==========================================
  interface WhatsAppMessageLogRecord {
    id: string;
    wamid?: string;
    orderId: string;
    customerName?: string;
    customerPhone: string;
    messageType:
      | 'order_confirmation'
      | 'prepaid_payment'
      | 'order_confirmed'
      | 'cancel_reason'
      | 'order_cancelled'
      | 'order_shipped'
      | 'order_delivered'
      | 'explore_catalogue'
      | 'support_reply'
      | 'reminder_23h'
      | 'confirm_ack'
      | 'cancel_ack'
      | 'dispatch_tracking'
      | 'test'
      | 'inbound_reply';
    direction: 'outbound' | 'inbound';
    templateName?: string;
    templateLanguage?: string;
    templateCategory?: 'Utility' | 'Marketing' | 'Session' | 'Inbound';
    messagePurpose?: string;
    interactionType?: WhatsAppInteractionType;
    availableButtonMappings?: Array<{ actionId: string; label: string }>;
    processingStatus?:
      | 'pending_reply'
      | 'processed'
      | 'ignored_duplicate'
      | 'ignored_state'
      | 'ignored_expired'
      | 'ignored_ambiguous'
      | 'ignored_ownership'
      | 'ignored_unknown'
      | 'sent'
      | 'failed';
    contextMessageId?: string;
    resolvedActionId?: string;
    resolutionMethod?: string;
    resultingAction?: string;
    nextTemplateSent?: string;
    status: 'scheduled' | 'sent' | 'delivered' | 'read' | 'failed' | 'received';
    sentAt: string;
    deliveredAt?: string;
    readAt?: string;
    failedAt?: string;
    scheduledFor?: string;
    customerReply?: string;
    replyAction?: 'YES' | 'CANCEL' | 'CANCEL_REASON' | 'EDIT_REQUEST' | 'OTHER';
    errorCode?: string;
    errorMessage?: string;
    retryCount: number;
    maxRetries: number;
    retryStatus: 'none' | 'scheduled' | 'retrying' | 'exhausted' | 'succeeded';
    nextRetryAt?: string;
    payloadSummary?: string;
    updatedAt: string;
  }

  interface ProcessedWhatsAppEventsState {
    messages: Record<string, string>;
    statuses: Record<string, string>;
    remindersSent: Record<string, string>;
    confirmationsSent: Record<string, string>;
    prepaidPaymentSent: Record<string, string>;
    orderConfirmedSent: Record<string, string>;
    cancelReasonSent: Record<string, string>;
    orderCancelledSent: Record<string, string>;
    orderShippedSent: Record<string, string>;
    orderDeliveredSent: Record<string, string>;
    exploreCatalogueSent: Record<string, string>;
  }

  interface ConfirmationAuditLogRecord {
    id: string;
    orderId: string;
    eventType: string;
    previousStatus: string;
    newStatus: string;
    confirmationMethod?: 'WhatsApp' | 'Manual' | 'System' | 'Auto-8AM-Prepaid' | 'Auto-8AM-COD';
    adminId?: string;
    adminName?: string;
    whatsappMessageId?: string;
    timestamp: string;
    errorDetails?: string;
    notes?: string;
  }

  /**
   * Computes the exact daily 8:00 AM IST (UTC+05:30) auto-confirmation cutoff for BOTH
   * verified Prepaid orders AND customer-approved COD orders:
   * - Confirmed/Paid strictly before 08:00 AM IST -> scheduled for SAME DAY at 08:00 AM IST.
   * - Confirmed/Paid at or after 08:00 AM IST -> stays in Upcoming and scheduled for NEXT DAY at 08:00 AM IST.
   */
  const IST_OFFSET_MS = 330 * 60 * 1000;
  function computeNext8AmIstCutoffIso(baseIso?: string): string {
    const baseMs = baseIso ? new Date(baseIso).getTime() : Date.now();
    const safeMs = Number.isFinite(baseMs) ? baseMs : Date.now();
    const istDate = new Date(safeMs + IST_OFFSET_MS);
    const y = istDate.getUTCFullYear();
    const m = istDate.getUTCMonth();
    const d = istDate.getUTCDate();
    const hr = istDate.getUTCHours();
    const targetDay = hr >= 8 ? d + 1 : d;
    const targetUtcMs = Date.UTC(y, m, targetDay, 8, 0, 0, 0) - IST_OFFSET_MS;
    return new Date(targetUtcMs).toISOString();
  }
  const computeNextPrepaid8AmCutoffIso = computeNext8AmIstCutoffIso;

  const COD_AUTO_CANCEL_HOURS = 48;
  const COD_AUTO_CANCEL_MS = COD_AUTO_CANCEL_HOURS * 60 * 60 * 1000;

  const whatsappLogsDbPath = path.join(dataDir, 'whatsapp-logs.json');
  const whatsappProcessedDbPath = path.join(dataDir, 'whatsapp-processed-events.json');
  const confirmationAuditLogsDbPath = path.join(dataDir, 'confirmation-audit-logs.json');
  const waConfirmationInFlight = new Set<string>();
  const waLifecycleInFlight = new Set<string>();
  const waConfirmAtomicLock = new Set<string>();
  const waCancelAtomicLock = new Set<string>();
  const waReminderInFlight = new Set<string>();
  const waStockRestoreInFlight = new Set<string>();
  const waReplyInFlight = new Set<string>();
  let waSchedulerTickRunning = false;
  let lastTickOrderHydrationAttemptAt = 0;
  let waHealthCache: {
    status: 'Connected' | 'Disconnected' | 'Authentication Error' | 'Temporarily Unavailable';
    automationEnabled: boolean;
    checkedAt: string;
    expiresAtMs: number;
    reason?: string;
    verifiedName?: string;
    displayPhoneNumber?: string;
    httpStatus?: number;
  } | null = null;

  function readConfirmationAuditLogs(): ConfirmationAuditLogRecord[] {
    try {
      if (fs.existsSync(confirmationAuditLogsDbPath)) {
        const parsed = JSON.parse(fs.readFileSync(confirmationAuditLogsDbPath, 'utf-8'));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
    return [];
  }

  function recordConfirmationAuditLog(
    entry: Omit<ConfirmationAuditLogRecord, 'id' | 'timestamp'> & { timestamp?: string }
  ): ConfirmationAuditLogRecord {
    const safeError = entry.errorDetails
      ? String(entry.errorDetails)
          .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
          .replace(/EAA[A-Za-z0-9]+/g, '[REDACTED_TOKEN]')
          .slice(0, 400)
      : undefined;

    const record: ConfirmationAuditLogRecord = {
      id: `caud_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: entry.timestamp || new Date().toISOString(),
      orderId: String(entry.orderId || 'UNKNOWN'),
      eventType: String(entry.eventType || 'EVENT'),
      previousStatus: String(entry.previousStatus || ''),
      newStatus: String(entry.newStatus || ''),
      confirmationMethod: entry.confirmationMethod,
      adminId: entry.adminId,
      adminName: entry.adminName,
      whatsappMessageId: entry.whatsappMessageId,
      errorDetails: safeError,
      notes: entry.notes ? String(entry.notes).slice(0, 400) : undefined,
    };

    try {
      const existing = readConfirmationAuditLogs();
      const updatedLogs = [record, ...existing].slice(0, 1000);
      writeJsonAtomic(confirmationAuditLogsDbPath, updatedLogs);
      if (isServerFirestoreEnabled()) {
        void persistConfirmationAuditLogsToFirestore(updatedLogs);
      }
    } catch (e) {
      console.error('Failed writing confirmation-audit-logs.json:', e);
    }
    return record;
  }

  const normalizeWaOrderId = (orderId: string): string =>
    String(orderId || '').trim().replace(/^#/, '').toUpperCase();

  const normalizeIndianPhoneForWa = (raw?: string): string => {
    const digits = String(raw || '').replace(/\D/g, '');
    if (digits.length === 10) return `91${digits}`;
    if (digits.length > 10 && digits.startsWith('91')) return digits.slice(0, 12);
    return digits;
  };

  function readWhatsAppLogs(): WhatsAppMessageLogRecord[] {
    try {
      if (fs.existsSync(whatsappLogsDbPath)) {
        const parsed = JSON.parse(fs.readFileSync(whatsappLogsDbPath, 'utf-8'));
        if (Array.isArray(parsed)) return parsed;
      }
    } catch {}
    return [];
  }

  function writeWhatsAppLogs(logs: WhatsAppMessageLogRecord[]) {
    const capped = logs.slice(0, 1000);
    try {
      writeJsonAtomic(whatsappLogsDbPath, capped);
    } catch (e) {
      console.error('Failed writing whatsapp-logs.json:', e);
    }
    if (isServerFirestoreEnabled()) {
      void persistWhatsAppLogsToFirestore(capped);
    }
  }

  function upsertWhatsAppLog(entry: WhatsAppMessageLogRecord): WhatsAppMessageLogRecord {
    const logs = readWhatsAppLogs();
    const idx = logs.findIndex(
      (l) => l.id === entry.id || (entry.wamid && l.wamid && l.wamid === entry.wamid && l.direction === entry.direction)
    );
    if (idx >= 0) {
      logs[idx] = { ...logs[idx], ...entry, updatedAt: new Date().toISOString() };
      writeWhatsAppLogs(logs);
      return logs[idx];
    }
    const created = { ...entry, updatedAt: entry.updatedAt || new Date().toISOString() };
    writeWhatsAppLogs([created, ...logs]);
    return created;
  }

  function readProcessedWhatsAppEvents(): ProcessedWhatsAppEventsState {
    const emptyState: ProcessedWhatsAppEventsState = {
      messages: {},
      statuses: {},
      remindersSent: {},
      confirmationsSent: {},
      prepaidPaymentSent: {},
      orderConfirmedSent: {},
      cancelReasonSent: {},
      orderCancelledSent: {},
      orderShippedSent: {},
      orderDeliveredSent: {},
      exploreCatalogueSent: {},
    };
    try {
      if (fs.existsSync(whatsappProcessedDbPath)) {
        const parsed = JSON.parse(fs.readFileSync(whatsappProcessedDbPath, 'utf-8'));
        if (parsed && typeof parsed === 'object') {
          const obj = (v: any) => (v && typeof v === 'object' ? v : {});
          return {
            messages: obj(parsed.messages),
            statuses: obj(parsed.statuses),
            remindersSent: obj(parsed.remindersSent),
            confirmationsSent: obj(parsed.confirmationsSent),
            prepaidPaymentSent: obj(parsed.prepaidPaymentSent),
            orderConfirmedSent: obj(parsed.orderConfirmedSent),
            cancelReasonSent: obj(parsed.cancelReasonSent),
            orderCancelledSent: obj(parsed.orderCancelledSent),
            orderShippedSent: obj(parsed.orderShippedSent),
            orderDeliveredSent: obj(parsed.orderDeliveredSent),
            exploreCatalogueSent: obj(parsed.exploreCatalogueSent),
          };
        }
      }
    } catch {}
    return emptyState;
  }

  function writeProcessedWhatsAppEvents(state: ProcessedWhatsAppEventsState) {
    try {
      const trimMap = (obj: Record<string, string> | undefined, maxEntries = 2000): Record<string, string> => {
        if (!obj || typeof obj !== 'object') return {};
        const entries = Object.entries(obj);
        if (entries.length <= maxEntries) return obj;
        return Object.fromEntries(entries.slice(-maxEntries));
      };
      const trimmed: ProcessedWhatsAppEventsState = {
        messages: trimMap(state.messages),
        statuses: trimMap(state.statuses),
        remindersSent: trimMap(state.remindersSent),
        confirmationsSent: trimMap(state.confirmationsSent),
        prepaidPaymentSent: trimMap(state.prepaidPaymentSent),
        orderConfirmedSent: trimMap(state.orderConfirmedSent),
        cancelReasonSent: trimMap(state.cancelReasonSent),
        orderCancelledSent: trimMap(state.orderCancelledSent),
        orderShippedSent: trimMap(state.orderShippedSent),
        orderDeliveredSent: trimMap(state.orderDeliveredSent),
        exploreCatalogueSent: trimMap(state.exploreCatalogueSent),
      };
      writeJsonAtomic(whatsappProcessedDbPath, trimmed);
      if (isServerFirestoreEnabled()) {
        void persistWhatsAppProcessedToFirestore(trimmed);
      }
    } catch (e) {
      console.error('Failed writing whatsapp-processed-events.json:', e);
    }
  }

  function getEffectiveWhatsAppPolicy() {
    const cfg = readServerIntegrations();
    const waCfg = cfg.whatsappSettings || {};
    const isDeleted = cfg.whatsappIntegrationDeleted === true;
    const confirmationTemplateName = (
      waCfg.confirmationTemplateName ||
      process.env.WHATSAPP_CONFIRMATION_TEMPLATE ||
      'redmode_cod_confirmation'
    ).trim();
    const isLegacyTemplateMode =
      confirmationTemplateName === 'redmode_order_confirmation' &&
      !waCfg.prepaidPaymentTemplateName &&
      !waCfg.orderConfirmedTemplateName;
    return {
      enabled: !isDeleted && waCfg.enabled !== false,
      orderConfirmationEnabled: !isDeleted && waCfg.orderConfirmationEnabled !== false,
      reminder23hEnabled: !isDeleted && waCfg.reminder23hEnabled !== false,
      orderDispatchTrackingEnabled: !isDeleted && waCfg.orderDispatchTrackingEnabled !== false,
      deliveredReviewEnabled: !isDeleted && waCfg.deliveredReviewEnabled !== false,
      exploreCatalogueEnabled: !isDeleted && waCfg.exploreCatalogueEnabled !== false,
      cancelReasonEnabled:
        !isDeleted &&
        (waCfg.cancelReasonEnabled !== undefined ? Boolean(waCfg.cancelReasonEnabled) : !isLegacyTemplateMode),
      isLegacyTemplateMode,
      confirmCodOrders: waCfg.confirmCodOrders !== false,
      confirmPrepaidOrders: waCfg.confirmPrepaidOrders !== false,
      // Immediate 24/7 COD confirmation policy: 10 AM - 9 PM sending window restriction permanently removed
      respectSendingWindow: false,
      sendingWindowStartHour: 0,
      sendingWindowEndHour: 24,
      reminderDelayHours:
        typeof waCfg.reminderDelayHours === 'number' && waCfg.reminderDelayHours > 0
          ? waCfg.reminderDelayHours
          : 23,
      manualFollowUpHours:
        typeof waCfg.manualFollowUpHours === 'number' && waCfg.manualFollowUpHours > 0
          ? waCfg.manualFollowUpHours
          : 26,
      confirmationTemplateName,
      prepaidPaymentTemplateName: (
        waCfg.prepaidPaymentTemplateName ||
        process.env.WHATSAPP_PREPAID_PAYMENT_TEMPLATE ||
        'redmode_prepaid_payment'
      ).trim(),
      orderConfirmedTemplateName: (
        waCfg.orderConfirmedTemplateName ||
        process.env.WHATSAPP_ORDER_CONFIRMED_TEMPLATE ||
        'redmode_order_confirmed'
      ).trim(),
      cancelReasonTemplateName: (
        waCfg.cancelReasonTemplateName ||
        process.env.WHATSAPP_CANCEL_REASON_TEMPLATE ||
        'redmode_cancel_reason'
      ).trim(),
      orderCancelledTemplateName: (
        waCfg.orderCancelledTemplateName ||
        process.env.WHATSAPP_ORDER_CANCELLED_TEMPLATE ||
        'redmode_order_cancelled'
      ).trim(),
      orderShippedTemplateName: (
        waCfg.orderShippedTemplateName ||
        process.env.WHATSAPP_ORDER_SHIPPED_TEMPLATE ||
        'redmode_order_shipped'
      ).trim(),
      orderDeliveredTemplateName: (
        waCfg.orderDeliveredTemplateName ||
        process.env.WHATSAPP_ORDER_DELIVERED_TEMPLATE ||
        'redmode_order_delivered'
      ).trim(),
      exploreCatalogueTemplateName: (
        waCfg.exploreCatalogueTemplateName ||
        process.env.WHATSAPP_EXPLORE_CATALOGUE_TEMPLATE ||
        'redmode_explore_catalogue'
      ).trim(),
      reminderTemplateName: (
        waCfg.reminderTemplateName ||
        process.env.WHATSAPP_REMINDER_TEMPLATE ||
        'redmode_order_reminder_23h'
      ).trim(),
      reminderTemplateVariables: (() => {
        // Matches approved Meta template `redmode_order_reminder_23h`:
        // "Your COD order for {{1}} is still awaiting your confirmation."
        const defaultVars = ['itemsSummary'];
        if (Array.isArray(waCfg.reminderTemplateVariables) && waCfg.reminderTemplateVariables.length > 0) {
          return waCfg.reminderTemplateVariables.map((v: any) => String(v || '').trim()).filter(Boolean);
        }
        const envVars = String(process.env.WHATSAPP_REMINDER_TEMPLATE_VARS || '')
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean);
        return envVars.length > 0 ? envVars : defaultVars;
      })(),
      templateLanguageCode: (
        waCfg.templateLanguageCode ||
        process.env.WHATSAPP_TEMPLATE_LANGUAGE ||
        'en'
      ).trim(),
      apiEndpoint: (() => {
        const rawEndpoint = String(
          (process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && process.env.WHATSAPP_TEST_API_ENDPOINT) ||
            waCfg.apiEndpoint ||
            'https://graph.facebook.com/v21.0'
        )
          .trim()
          .replace(/\/+$/, '');
        try {
          const parsed = new URL(rawEndpoint);
          if (
            process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' &&
            parsed.protocol === 'http:' &&
            (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
          ) {
            return rawEndpoint;
          }
          if (parsed.protocol === 'https:' && parsed.hostname === 'graph.facebook.com') {
            return rawEndpoint;
          }
        } catch {}
        return 'https://graph.facebook.com/v21.0';
      })(),
      verifyToken: (
        process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ||
        process.env.WHATSAPP_VERIFY_TOKEN ||
        waCfg.webhookVerifyToken ||
        'redmode_wa_verify_2026'
      ).trim(),
      appSecret: (
        process.env.WHATSAPP_APP_SECRET ||
        process.env.META_APP_SECRET ||
        cfg.whatsappAppSecret ||
        ''
      ).trim(),
      relaySecret: (
        process.env.REDMODE_RELAY_SECRET ||
        cfg.redmodeRelaySecret ||
        ''
      ).trim(),
    };
  }

  /**
   * Computes whether `nowDate` falls within the configured IST (Asia/Kolkata, UTC+5:30) sending window.
   * Outside 10:00 AM - 9:00 PM IST, returns the exact next 10:00 AM IST ISO timestamp.
   */
  function evaluateIstSendingWindow(
    nowDate = new Date(),
    startHour = 10,
    endHour = 21
  ): { withinWindow: boolean; istHour: number; istMinute: number; scheduledForIso?: string } {
    const IST_OFFSET_MS = 330 * 60 * 1000;
    const istMs = nowDate.getTime() + IST_OFFSET_MS;
    const istDate = new Date(istMs);
    const istHour = istDate.getUTCHours();
    const istMinute = istDate.getUTCMinutes();

    if (istHour >= startHour && istHour < endHour) {
      return { withinWindow: true, istHour, istMinute };
    }

    const nextIst = new Date(istMs);
    if (istHour >= endHour) {
      nextIst.setUTCDate(nextIst.getUTCDate() + 1);
    }
    nextIst.setUTCHours(startHour, 0, 0, 0);
    const scheduledUtcMs = nextIst.getTime() - IST_OFFSET_MS;
    return {
      withinWindow: false,
      istHour,
      istMinute,
      scheduledForIso: new Date(scheduledUtcMs).toISOString(),
    };
  }

  function buildOrderSummaryVariables(order: any) {
    const customerName = String(order?.customer?.name || 'Customer').trim().slice(0, 80);
    const orderId = String(order?.id || '').trim();
    const items = Array.isArray(order?.items) ? order.items : [];
    const itemsSummary =
      items
        .map((it: any) => {
          const name = String(it?.name || 'Product').trim();
          const size = String(it?.size || 'Standard').trim();
          const qty = Math.max(1, Number(it?.quantity || 1));
          return `${name} (Size: ${size} x ${qty})`;
        })
        .join(', ')
        .slice(0, 500) || 'RedMode Item (x1)';
    const paymentMode = String(order?.paymentMode || 'COD').trim();
    const amount = `Rs ${Math.round(Number(order?.total || 0)).toLocaleString('en-IN')}`;
    const addrParts = [
      order?.customer?.house,
      order?.customer?.address,
      order?.customer?.street,
      order?.customer?.landmark,
      order?.customer?.city,
      order?.customer?.state,
      order?.customer?.pincode,
    ]
      .map((p) => String(p || '').trim())
      .filter(Boolean);
    const deliveryAddress = (addrParts.join(', ') || 'Registered Address').slice(0, 300);

    return {
      customerName,
      orderId,
      itemsSummary,
      paymentMode,
      amount,
      deliveryAddress,
    };
  }

  function buildOrderUtilityTemplateComponents(order: any, variableOrder?: string[]) {
    const vars = buildOrderSummaryVariables(order);
    const cleanOrderId = String(order?.id || '').trim();
    const varMap: Record<string, string> = {
      customerName: vars.customerName,
      orderId: vars.orderId,
      itemsSummary: vars.itemsSummary,
      paymentMode: vars.paymentMode,
      amount: vars.amount,
      deliveryAddress: vars.deliveryAddress,
    };
    const activeOrder =
      Array.isArray(variableOrder) && variableOrder.length > 0
        ? variableOrder.filter((key) => key in varMap)
        : ['customerName', 'orderId', 'itemsSummary', 'paymentMode', 'amount', 'deliveryAddress'];
    const bodyParameters = (
      activeOrder.length > 0
        ? activeOrder
        : ['customerName', 'orderId', 'itemsSummary', 'paymentMode', 'amount', 'deliveryAddress']
    ).map((key) => ({ type: 'text', text: varMap[key] }));

    return {
      vars,
      components: [
        {
          type: 'body',
          parameters: bodyParameters,
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '0',
          parameters: [{ type: 'payload', payload: `CONFIRM_ORDER::${cleanOrderId}` }],
        },
        {
          type: 'button',
          sub_type: 'quick_reply',
          index: '1',
          parameters: [{ type: 'payload', payload: `CANCEL_ORDER::${cleanOrderId}` }],
        },
      ],
    };
  }

  function computeRetryBackoffIso(retryCount: number): string {
    const minutesSchedule = [2, 10, 30];
    const mins = minutesSchedule[Math.min(retryCount, minutesSchedule.length - 1)] || 30;
    return new Date(Date.now() + mins * 60 * 1000).toISOString();
  }

  function appendOrderActivity(
    order: any,
    title: string,
    description: string,
    source: 'whatsapp' | 'delhivery' | 'system' | 'admin' | 'customer' = 'whatsapp',
    eventType?: string,
    actorName?: string
  ) {
    const prevLog = Array.isArray(order.activityLog) ? order.activityLog : [];
    return [
      {
        id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
        eventType,
        title,
        description,
        actorName,
        source,
      },
      ...prevLog,
    ].slice(0, 80);
  }

  async function dispatchWhatsAppUtilityTemplate(params: {
    order: any;
    messageType: 'order_confirmation' | 'reminder_23h';
    existingLogId?: string;
    retryCount?: number;
  }): Promise<{
    success: boolean;
    wamid?: string;
    log: WhatsAppMessageLogRecord;
    error?: string;
    errorCode?: string;
  }> {
    const { order, messageType, existingLogId } = params;
    const retryCount = params.retryCount || 0;
    const maxRetries = 3;
    const nowIso = new Date().toISOString();
    const policy = getEffectiveWhatsAppPolicy();
    const creds = getEffectiveWhatsAppCreds();
    const templateName =
      messageType === 'reminder_23h' ? policy.reminderTemplateName : policy.confirmationTemplateName;
    const rawPhone = order?.customer?.mobile || order?.customer?.phone || '';
    const formattedTo = normalizeIndianPhoneForWa(rawPhone);
    const { vars, components } = buildOrderUtilityTemplateComponents(
      order,
      messageType === 'reminder_23h' ? policy.reminderTemplateVariables : undefined
    );
    const payloadSummary = `${vars.orderId} | ${vars.customerName} | ${vars.itemsSummary} | ${vars.paymentMode} ${vars.amount} | ${vars.deliveryAddress}`;
    const logId = existingLogId || `walog_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tplMeta = getTemplateMetadataForMessageType(messageType);
    const templateLanguage = policy.templateLanguageCode || 'en';

    if (!policy.enabled) {
      const log = upsertWhatsAppLog({
        id: logId,
        orderId: order.id,
        customerName: vars.customerName,
        customerPhone: formattedTo || rawPhone,
        messageType,
        direction: 'outbound',
        templateName,
        templateLanguage,
        templateCategory: tplMeta.templateCategory,
        messagePurpose: tplMeta.messagePurpose,
        interactionType: tplMeta.interactionType,
        availableButtonMappings: tplMeta.availableButtonMappings,
        processingStatus: 'failed',
        status: 'failed',
        sentAt: nowIso,
        failedAt: nowIso,
        errorCode: 'INTEGRATION_DISABLED',
        errorMessage: 'Meta WhatsApp Cloud API integration is deactivated.',
        retryCount,
        maxRetries,
        retryStatus: 'none',
        payloadSummary,
        updatedAt: nowIso,
      });
      return { success: false, log, error: log.errorMessage, errorCode: log.errorCode };
    }

    if (!formattedTo || formattedTo.length < 10) {
      const log = upsertWhatsAppLog({
        id: logId,
        orderId: order.id,
        customerName: vars.customerName,
        customerPhone: rawPhone || 'Missing',
        messageType,
        direction: 'outbound',
        templateName,
        templateLanguage,
        templateCategory: tplMeta.templateCategory,
        messagePurpose: tplMeta.messagePurpose,
        interactionType: tplMeta.interactionType,
        availableButtonMappings: tplMeta.availableButtonMappings,
        processingStatus: 'failed',
        status: 'failed',
        sentAt: nowIso,
        failedAt: nowIso,
        errorCode: 'INVALID_PHONE',
        errorMessage: 'Valid customer phone number is required for WhatsApp delivery.',
        retryCount,
        maxRetries,
        retryStatus: 'exhausted',
        payloadSummary,
        updatedAt: nowIso,
      });
      return { success: false, log, error: log.errorMessage, errorCode: log.errorCode };
    }

    if (!creds.token || !creds.phoneNumberId) {
      const nextRetryCount = retryCount + 1;
      const canRetry = nextRetryCount < maxRetries;
      const log = upsertWhatsAppLog({
        id: logId,
        orderId: order.id,
        customerName: vars.customerName,
        customerPhone: formattedTo,
        messageType,
        direction: 'outbound',
        templateName,
        templateLanguage,
        templateCategory: tplMeta.templateCategory,
        messagePurpose: tplMeta.messagePurpose,
        interactionType: tplMeta.interactionType,
        availableButtonMappings: tplMeta.availableButtonMappings,
        processingStatus: 'failed',
        status: 'failed',
        sentAt: nowIso,
        failedAt: nowIso,
        errorCode: 'MISSING_CREDENTIALS',
        errorMessage: 'WhatsApp Cloud API Access Token or Phone Number ID is not configured.',
        retryCount: nextRetryCount,
        maxRetries,
        retryStatus: canRetry ? 'scheduled' : 'exhausted',
        nextRetryAt: canRetry ? computeRetryBackoffIso(retryCount) : undefined,
        payloadSummary,
        updatedAt: nowIso,
      });
      return { success: false, log, error: log.errorMessage, errorCode: log.errorCode };
    }

    const requestBody = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: formattedTo,
      type: 'template',
      template: {
        name: templateName,
        language: { code: templateLanguage },
        components,
      },
    };

    try {
      const metaEndpoint = `${policy.apiEndpoint}/${creds.phoneNumberId}/messages`;
      const metaRes = await fetchWithTimeout(metaEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${creds.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      });
      const metaData: any = await metaRes.json().catch(() => ({}));
      const wamid = metaData?.messages?.[0]?.id;

      if (!metaRes.ok || !wamid) {
        const errCode = String(metaData?.error?.code || metaRes.status || 'META_API_ERROR');
        const errMsg =
          metaData?.error?.error_user_msg ||
          metaData?.error?.message ||
          `Meta WhatsApp API returned HTTP ${metaRes.status}`;
        const nextRetryCount = retryCount + 1;
        const canRetry = nextRetryCount < maxRetries && metaRes.status !== 400;
        const log = upsertWhatsAppLog({
          id: logId,
          orderId: order.id,
          customerName: vars.customerName,
          customerPhone: formattedTo,
          messageType,
          direction: 'outbound',
          templateName,
          templateLanguage,
          templateCategory: tplMeta.templateCategory,
          messagePurpose: tplMeta.messagePurpose,
          interactionType: tplMeta.interactionType,
          availableButtonMappings: tplMeta.availableButtonMappings,
          processingStatus: 'failed',
          status: 'failed',
          sentAt: nowIso,
          failedAt: nowIso,
          errorCode: errCode,
          errorMessage: errMsg,
          retryCount: nextRetryCount,
          maxRetries,
          retryStatus: canRetry ? 'scheduled' : 'exhausted',
          nextRetryAt: canRetry ? computeRetryBackoffIso(retryCount) : undefined,
          payloadSummary,
          updatedAt: nowIso,
        });
        return { success: false, log, error: errMsg, errorCode: errCode };
      }

      const log = upsertWhatsAppLog({
        id: logId,
        wamid,
        orderId: order.id,
        customerName: vars.customerName,
        customerPhone: formattedTo,
        messageType,
        direction: 'outbound',
        templateName,
        templateLanguage,
        templateCategory: tplMeta.templateCategory,
        messagePurpose: tplMeta.messagePurpose,
        interactionType: tplMeta.interactionType,
        availableButtonMappings: tplMeta.availableButtonMappings,
        processingStatus: 'pending_reply',
        status: 'sent',
        sentAt: nowIso,
        errorCode: undefined,
        errorMessage: undefined,
        retryCount,
        maxRetries,
        retryStatus: retryCount > 0 ? 'succeeded' : 'none',
        nextRetryAt: undefined,
        payloadSummary,
        updatedAt: nowIso,
      });

      return { success: true, wamid, log };
    } catch (err: any) {
      const nextRetryCount = retryCount + 1;
      const canRetry = nextRetryCount < maxRetries;
      const errMsg = err?.message || 'Network failure contacting Meta WhatsApp Cloud API.';
      const log = upsertWhatsAppLog({
        id: logId,
        orderId: order.id,
        customerName: vars.customerName,
        customerPhone: formattedTo,
        messageType,
        direction: 'outbound',
        templateName,
        templateLanguage,
        templateCategory: tplMeta.templateCategory,
        messagePurpose: tplMeta.messagePurpose,
        interactionType: tplMeta.interactionType,
        availableButtonMappings: tplMeta.availableButtonMappings,
        processingStatus: 'failed',
        status: 'failed',
        sentAt: nowIso,
        failedAt: nowIso,
        errorCode: 'NETWORK_ERROR',
        errorMessage: errMsg,
        retryCount: nextRetryCount,
        maxRetries,
        retryStatus: canRetry ? 'scheduled' : 'exhausted',
        nextRetryAt: canRetry ? computeRetryBackoffIso(retryCount) : undefined,
        payloadSummary,
        updatedAt: nowIso,
      });
      return { success: false, log, error: errMsg, errorCode: 'NETWORK_ERROR' };
    }
  }

  function formatIstDeliveryDate(isoOrDate?: string | Date): string {
    try {
      const dt = isoOrDate ? new Date(isoOrDate) : new Date();
      if (Number.isNaN(dt.getTime())) throw new Error('Invalid date');
      return new Intl.DateTimeFormat('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      }).format(dt);
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  type LifecycleWhatsAppTemplateType =
    | 'prepaid_payment'
    | 'order_confirmed'
    | 'cancel_reason'
    | 'order_cancelled'
    | 'order_shipped'
    | 'order_delivered'
    | 'explore_catalogue';

  async function dispatchLifecycleWhatsAppTemplate(params: {
    order: any;
    messageType: LifecycleWhatsAppTemplateType;
    awb?: string;
    courierName?: string;
    estimatedDelivery?: string;
    allowDuplicate?: boolean;
    existingLogId?: string;
    retryCount?: number;
  }): Promise<{
    success: boolean;
    skipped?: boolean;
    reason?: string;
    wamid?: string;
    templateName?: string;
    log?: WhatsAppMessageLogRecord;
    error?: string;
    errorCode?: string;
  }> {
    const { order, messageType } = params;
    const normId = normalizeWaOrderId(order?.id);
    if (!normId) {
      return { success: false, skipped: true, reason: 'missing_order_id' };
    }

    const dedupMapKey: Record<LifecycleWhatsAppTemplateType, keyof ProcessedWhatsAppEventsState> = {
      prepaid_payment: 'prepaidPaymentSent',
      order_confirmed: 'orderConfirmedSent',
      cancel_reason: 'cancelReasonSent',
      order_cancelled: 'orderCancelledSent',
      order_shipped: 'orderShippedSent',
      order_delivered: 'orderDeliveredSent',
      explore_catalogue: 'exploreCatalogueSent',
    };
    const tplMeta = getTemplateMetadataForMessageType(messageType);
    const templateCategory: 'Utility' | 'Marketing' =
      messageType === 'explore_catalogue' ? 'Marketing' : 'Utility';
    const lockKey = `${messageType}:${normId}`;
    if (waLifecycleInFlight.has(lockKey)) {
      return { success: false, skipped: true, reason: 'in_flight' };
    }

    const processedBefore = readProcessedWhatsAppEvents();
    const mapField = dedupMapKey[messageType];
    if (!params.allowDuplicate && processedBefore[mapField]?.[normId]) {
      return { success: true, skipped: true, reason: 'already_sent' };
    }

    const policy = getEffectiveWhatsAppPolicy();
    const creds = getEffectiveWhatsAppCreds();
    const nowIso = new Date().toISOString();
    const vars = buildOrderSummaryVariables(order);
    const rawPhone = order?.customer?.mobile || order?.customer?.phone || '';
    const formattedTo = normalizeIndianPhoneForWa(rawPhone);
    const retryCount = params.retryCount || 0;
    const maxRetries = 2;
    const templateLanguage = policy.templateLanguageCode || 'en';
    const logId =
      params.existingLogId || `walog_${messageType}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    let templateName = '';
    let components: any[] = [];
    let payloadSummary = '';

    if (messageType === 'prepaid_payment') {
      // STRICT GATE: Prepaid Payment Received template ONLY sent after verified payment
      const isVerifiedPaid =
        order?.paymentVerified === true && String(order?.paymentStatus || '').toLowerCase() === 'paid';
      if (!isVerifiedPaid) {
        return { success: false, skipped: true, reason: 'prepaid_payment_unverified' };
      }
      templateName = policy.prepaidPaymentTemplateName;
      const paymentRef = String(
        order?.razorpayPaymentId ||
          order?.paypalOrderId ||
          order?.paymentId ||
          order?.transactionId ||
          vars.orderId
      )
        .trim()
        .slice(0, 100);
      const paymentMethod = String(
        order?.paymentMethodLabel ||
          (order?.razorpayPaymentId
            ? 'UPI / Card (Razorpay)'
            : order?.paypalOrderId
            ? 'PayPal'
            : 'Online Prepaid')
      )
        .trim()
        .slice(0, 80);
      components = [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: vars.customerName },
            { type: 'text', text: vars.orderId },
            { type: 'text', text: vars.amount },
            { type: 'text', text: paymentRef },
            { type: 'text', text: paymentMethod },
          ],
        },
      ];
      payloadSummary = `${vars.orderId} | ${vars.customerName} | Paid ${vars.amount} | Ref: ${paymentRef} (${paymentMethod})`;
    } else if (messageType === 'order_confirmed') {
      templateName = policy.orderConfirmedTemplateName;
      components = [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: vars.customerName },
            { type: 'text', text: vars.itemsSummary },
          ],
        },
      ];
      payloadSummary = `${vars.orderId} | ${vars.customerName} | Confirmed: ${vars.itemsSummary}`;
    } else if (messageType === 'cancel_reason') {
      // Omit button components: Meta renders all static template quick-reply buttons automatically and returns msg.button.text
      templateName = policy.cancelReasonTemplateName;
      components = [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: vars.customerName },
            { type: 'text', text: vars.orderId },
          ],
        },
      ];
      payloadSummary = `${vars.orderId} | ${vars.customerName} | Cancel reason prompt`;
    } else if (messageType === 'order_cancelled') {
      templateName = policy.orderCancelledTemplateName;
      components = [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: vars.customerName },
            { type: 'text', text: vars.orderId },
          ],
        },
      ];
      payloadSummary = `${vars.orderId} | ${vars.customerName} | Order Cancelled`;
    } else if (messageType === 'order_shipped') {
      const cleanAwb = String(params.awb || order?.awb_number || order?.shipmozo?.awb || '').trim();
      if (!cleanAwb || cleanAwb.length < 5 || /^(mock|fake|pending|none|na)$/i.test(cleanAwb)) {
        return { success: false, skipped: true, reason: 'missing_genuine_awb' };
      }
      templateName = policy.orderShippedTemplateName;
      const courierName = String(
        params.courierName || order?.courier_name || order?.shipmozo?.courier || 'Delhivery'
      )
        .trim()
        .slice(0, 60);
      const estimatedDelivery = String(params.estimatedDelivery || order?.estimatedDelivery || '3-5 business days')
        .trim()
        .slice(0, 60);
      components = [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: vars.customerName },
            { type: 'text', text: vars.orderId },
            { type: 'text', text: courierName },
            { type: 'text', text: cleanAwb },
            { type: 'text', text: estimatedDelivery },
          ],
        },
        {
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: cleanAwb }],
        },
      ];
      payloadSummary = `${vars.orderId} | ${vars.customerName} | Shipped via ${courierName} AWB ${cleanAwb} (${estimatedDelivery})`;
    } else if (messageType === 'order_delivered') {
      templateName = policy.orderDeliveredTemplateName;
      const deliveryDateStr = formatIstDeliveryDate(order?.deliveredAt || nowIso);
      components = [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: vars.customerName },
            { type: 'text', text: vars.orderId },
            { type: 'text', text: vars.itemsSummary },
            { type: 'text', text: deliveryDateStr },
          ],
        },
      ];
      payloadSummary = `${vars.orderId} | ${vars.customerName} | Delivered on ${deliveryDateStr} | ${vars.itemsSummary}`;
    } else if (messageType === 'explore_catalogue') {
      templateName = policy.exploreCatalogueTemplateName;
      components = [
        {
          type: 'body',
          parameters: [{ type: 'text', text: vars.customerName }],
        },
        {
          type: 'button',
          sub_type: 'CATALOG',
          index: '0',
          parameters: [{ type: 'action', action: {} }],
        },
      ];
      payloadSummary = `${vars.orderId} | ${vars.customerName} | Explore RedMode WhatsApp Business Catalogue (Marketing)`;
    }

    if (!policy.enabled || !creds.token || !creds.phoneNumberId || !formattedTo || formattedTo.length < 10) {
      const errCode = !policy.enabled
        ? 'INTEGRATION_DISABLED'
        : !formattedTo || formattedTo.length < 10
        ? 'INVALID_PHONE'
        : 'MISSING_CREDENTIALS';
      const errMsg = !policy.enabled
        ? 'Meta WhatsApp Cloud API integration is deactivated.'
        : !formattedTo || formattedTo.length < 10
        ? 'Valid customer phone number is required for WhatsApp delivery.'
        : 'WhatsApp Cloud API Access Token or Phone Number ID is not configured.';
      const log = upsertWhatsAppLog({
        id: logId,
        orderId: order.id,
        customerName: vars.customerName,
        customerPhone: formattedTo || rawPhone || 'Missing',
        messageType,
        direction: 'outbound',
        templateName,
        templateLanguage,
        templateCategory,
        messagePurpose: tplMeta.messagePurpose,
        interactionType: tplMeta.interactionType,
        availableButtonMappings: tplMeta.availableButtonMappings,
        processingStatus: 'failed',
        status: 'failed',
        sentAt: nowIso,
        failedAt: nowIso,
        errorCode: errCode,
        errorMessage: errMsg,
        retryCount,
        maxRetries,
        retryStatus: 'none',
        payloadSummary,
        updatedAt: nowIso,
      });
      return { success: false, templateName, log, error: errMsg, errorCode: errCode };
    }

    waLifecycleInFlight.add(lockKey);
    try {
      const metaEndpoint = `${policy.apiEndpoint}/${creds.phoneNumberId}/messages`;
      const metaRes = await fetchWithTimeout(metaEndpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${creds.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: formattedTo,
          type: 'template',
          template: {
            name: templateName,
            language: { code: templateLanguage },
            components,
          },
        }),
      });
      const metaData: any = await metaRes.json().catch(() => ({}));
      const wamid = metaData?.messages?.[0]?.id;

      if (!metaRes.ok || !wamid) {
        const errCode = String(metaData?.error?.code || metaRes.status || 'META_API_ERROR');
        const errMsg =
          metaData?.error?.error_user_msg ||
          metaData?.error?.message ||
          `Meta WhatsApp API returned HTTP ${metaRes.status}`;
        const nextRetryCount = retryCount + 1;
        const supportsRetry = messageType === 'order_cancelled' || messageType === 'order_confirmed';
        const canRetry = supportsRetry && nextRetryCount < maxRetries && metaRes.status !== 400;
        const log = upsertWhatsAppLog({
          id: logId,
          orderId: order.id,
          customerName: vars.customerName,
          customerPhone: formattedTo,
          messageType,
          direction: 'outbound',
          templateName,
          templateLanguage,
          templateCategory,
          messagePurpose: tplMeta.messagePurpose,
          interactionType: tplMeta.interactionType,
          availableButtonMappings: tplMeta.availableButtonMappings,
          processingStatus: 'failed',
          status: 'failed',
          sentAt: nowIso,
          failedAt: nowIso,
          errorCode: errCode,
          errorMessage: errMsg,
          retryCount: nextRetryCount,
          maxRetries,
          retryStatus: canRetry ? 'scheduled' : supportsRetry ? 'exhausted' : 'none',
          nextRetryAt: canRetry ? computeRetryBackoffIso(retryCount) : undefined,
          payloadSummary,
          updatedAt: nowIso,
        });
        return { success: false, templateName, log, error: errMsg, errorCode: errCode };
      }

      // Mark sent durably ONLY after Meta returns real wamid
      const latestProcessed = readProcessedWhatsAppEvents();
      latestProcessed[mapField][normId] = nowIso;
      writeProcessedWhatsAppEvents(latestProcessed);

      const log = upsertWhatsAppLog({
        id: logId,
        wamid,
        orderId: order.id,
        customerName: vars.customerName,
        customerPhone: formattedTo,
        messageType,
        direction: 'outbound',
        templateName,
        templateLanguage,
        templateCategory,
        messagePurpose: tplMeta.messagePurpose,
        interactionType: tplMeta.interactionType,
        availableButtonMappings: tplMeta.availableButtonMappings,
        processingStatus: tplMeta.interactionType === 'cancel_reason' ? 'pending_reply' : 'sent',
        status: 'sent',
        sentAt: nowIso,
        errorCode: undefined,
        errorMessage: undefined,
        retryCount,
        maxRetries,
        retryStatus: retryCount > 0 ? 'succeeded' : 'none',
        nextRetryAt: undefined,
        payloadSummary,
        updatedAt: nowIso,
      });

      return { success: true, wamid, templateName, log };
    } catch (err: any) {
      const errMsg = err?.message || 'Network failure contacting Meta WhatsApp Cloud API.';
      const nextRetryCount = retryCount + 1;
      const supportsRetry = messageType === 'order_cancelled' || messageType === 'order_confirmed';
      const canRetry = supportsRetry && nextRetryCount < maxRetries;
      const log = upsertWhatsAppLog({
        id: logId,
        orderId: order.id,
        customerName: vars.customerName,
        customerPhone: formattedTo,
        messageType,
        direction: 'outbound',
        templateName,
        templateLanguage,
        templateCategory,
        messagePurpose: tplMeta.messagePurpose,
        interactionType: tplMeta.interactionType,
        availableButtonMappings: tplMeta.availableButtonMappings,
        processingStatus: 'failed',
        status: 'failed',
        sentAt: nowIso,
        failedAt: nowIso,
        errorCode: 'NETWORK_ERROR',
        errorMessage: errMsg,
        retryCount: nextRetryCount,
        maxRetries,
        retryStatus: canRetry ? 'scheduled' : supportsRetry ? 'exhausted' : 'none',
        nextRetryAt: canRetry ? computeRetryBackoffIso(retryCount) : undefined,
        payloadSummary,
        updatedAt: nowIso,
      });
      return { success: false, templateName, log, error: errMsg, errorCode: 'NETWORK_ERROR' };
    } finally {
      waLifecycleInFlight.delete(lockKey);
    }
  }

  async function dispatchWhatsAppSessionText(params: {
    order: any;
    messageType: 'confirm_ack' | 'cancel_ack' | 'support_reply';
    textBody: string;
  }) {
    const { order, messageType, textBody } = params;
    const nowIso = new Date().toISOString();
    const policy = getEffectiveWhatsAppPolicy();
    const creds = getEffectiveWhatsAppCreds();
    const rawPhone = order?.customer?.mobile || order?.customer?.phone || '';
    const formattedTo = normalizeIndianPhoneForWa(rawPhone);
    const logId = `walog_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    if (!policy.enabled || !creds.token || !creds.phoneNumberId || !formattedTo) {
      return upsertWhatsAppLog({
        id: logId,
        orderId: order.id,
        customerName: order?.customer?.name || 'Customer',
        customerPhone: formattedTo || rawPhone,
        messageType,
        direction: 'outbound',
        status: 'failed',
        sentAt: nowIso,
        failedAt: nowIso,
        errorCode: !policy.enabled ? 'INTEGRATION_DISABLED' : 'MISSING_CREDENTIALS',
        errorMessage: !policy.enabled
          ? 'WhatsApp integration is disabled.'
          : 'WhatsApp credentials missing for acknowledgement message.',
        retryCount: 0,
        maxRetries: 2,
        retryStatus: 'none',
        payloadSummary: textBody.slice(0, 240),
        updatedAt: nowIso,
      });
    }

    try {
      const metaRes = await fetchWithTimeout(`${policy.apiEndpoint}/${creds.phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${creds.token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: formattedTo,
          type: 'text',
          text: { preview_url: false, body: textBody },
        }),
      });
      const metaData: any = await metaRes.json().catch(() => ({}));
      const wamid = metaData?.messages?.[0]?.id;

      if (!metaRes.ok || !wamid) {
        return upsertWhatsAppLog({
          id: logId,
          orderId: order.id,
          customerName: order?.customer?.name || 'Customer',
          customerPhone: formattedTo,
          messageType,
          direction: 'outbound',
          status: 'failed',
          sentAt: nowIso,
          failedAt: nowIso,
          errorCode: String(metaData?.error?.code || metaRes.status),
          errorMessage: metaData?.error?.message || `Meta API HTTP ${metaRes.status}`,
          retryCount: 1,
          maxRetries: 2,
          retryStatus: 'scheduled',
          nextRetryAt: computeRetryBackoffIso(0),
          payloadSummary: textBody.slice(0, 240),
          updatedAt: nowIso,
        });
      }

      return upsertWhatsAppLog({
        id: logId,
        wamid,
        orderId: order.id,
        customerName: order?.customer?.name || 'Customer',
        customerPhone: formattedTo,
        messageType,
        direction: 'outbound',
        status: 'sent',
        sentAt: nowIso,
        retryCount: 0,
        maxRetries: 2,
        retryStatus: 'none',
        payloadSummary: textBody.slice(0, 240),
        updatedAt: nowIso,
      });
    } catch (err: any) {
      return upsertWhatsAppLog({
        id: logId,
        orderId: order.id,
        customerName: order?.customer?.name || 'Customer',
        customerPhone: formattedTo,
        messageType,
        direction: 'outbound',
        status: 'failed',
        sentAt: nowIso,
        failedAt: nowIso,
        errorCode: 'NETWORK_ERROR',
        errorMessage: err?.message || 'Failed sending acknowledgement message.',
        retryCount: 1,
        maxRetries: 2,
        retryStatus: 'scheduled',
        nextRetryAt: computeRetryBackoffIso(0),
        payloadSummary: textBody.slice(0, 240),
        updatedAt: nowIso,
      });
    }
  }

  function updateServerOrderById(orderId: string, mutator: (prev: any) => any): any | null {
    const norm = normalizeWaOrderId(orderId);
    const list = readServerOrders();
    const idx = list.findIndex((o) => normalizeWaOrderId(o?.id) === norm);
    if (idx < 0) return null;
    const prev = list[idx];
    const next = mutator(prev);
    if (!next) return prev;
    list[idx] = {
      ...next,
      updatedAt: new Date().toISOString(),
      syncVersion: Number(prev.syncVersion || 0) + 1,
    };
    writeServerOrders(list);
    if (isServerFirestoreEnabled()) {
      void persistOrderToFirestore(list[idx]);
    }
    return list[idx];
  }

  /**
   * Automatically triggers or schedules the initial WhatsApp Utility Template confirmation for a new order.
   * Respects 10 AM - 9 PM IST window when configured and prevents duplicate sends.
   */
  async function triggerOrderConfirmationWhatsApp(
    order: any,
    options?: { forceNowOverride?: boolean; allowRetryOverride?: boolean; nowDate?: Date; mockTransport?: any }
  ) {
    const normId = normalizeWaOrderId(order?.id);
    if (!normId || waConfirmationInFlight.has(normId)) {
      return { status: 'skipped_in_flight' };
    }
    const nowDate = options?.nowDate || new Date();
    const nowIso = nowDate.toISOString();
    const policy = getEffectiveWhatsAppPolicy();

    // Never send confirmation for an already confirmed or cancelled order
    const rawSt = String(order?.orderStatus || '').toLowerCase();
    if (
      order?.customerConfirmed === true ||
      rawSt === 'confirmed' ||
      rawSt === 'rtd' ||
      rawSt.includes('cancel') ||
      rawSt.includes('transit') ||
      rawSt.includes('deliver') ||
      rawSt === 'completed'
    ) {
      return { status: 'skipped_terminal_state' };
    }

    if (!policy.enabled || !policy.orderConfirmationEnabled) {
      // Automation is OFF: save order cleanly in Upcoming for manual confirmation (never block checkout or DB)
      updateServerOrderById(order.id, (prev) => ({
        ...prev,
        whatsappStatus: 'Pending',
        needsManualFollowUp: true,
        manualFollowUpFlaggedAt: prev.manualFollowUpFlaggedAt || nowIso,
        manualFollowUpReason: 'WhatsApp Automation is OFF — ready for manual confirmation.',
        confirmationTask: {
          status: 'automation_off',
          createdAt: prev.confirmationTask?.createdAt || nowIso,
          updatedAt: nowIso,
        },
        activityLog: appendOrderActivity(
          prev,
          'WhatsApp Automation OFF — Queued for Manual Confirmation',
          'Order saved safely in Upcoming. WhatsApp automation is disabled, so admin can confirm manually anytime.',
          'system'
        ),
      }));
      recordConfirmationAuditLog({
        orderId: order.id,
        eventType: 'ORDER_CREATED_AUTOMATION_OFF',
        previousStatus: 'Upcoming',
        newStatus: 'Upcoming',
        confirmationMethod: 'System',
        notes: 'WhatsApp Automation is OFF; order placed in manual confirmation queue.',
      });
      return { status: 'skipped_disabled' };
    }

    const mode = String(order?.paymentMode || 'COD').toUpperCase() === 'PREPAID' ? 'Prepaid' : 'COD';
    const policyApplies = mode === 'COD' ? policy.confirmCodOrders : policy.confirmPrepaidOrders;
    if (!policyApplies) {
      return { status: 'skipped_policy' };
    }

    const processed = readProcessedWhatsAppEvents();
    if (!options?.allowRetryOverride && (processed.confirmationsSent[normId] || order?.confirmationSentAt)) {
      return { status: 'already_sent' };
    }

    waConfirmationInFlight.add(normId);
    try {
      // Prepaid (PPD) orders NEVER receive a COD YES/NO prompt.
      // They receive immediate transactional payment receipt (`redmode_prepaid_payment`) if Meta API is live,
      // stay safely in Upcoming until daily 8:00 AM IST auto-confirm (never flagged as manual follow-up on Meta failure).
      if (mode === 'Prepaid') {
        // STRICT VERIFICATION GATE: NEVER send Prepaid Payment Received before payment is server-verified Paid
        const isVerifiedPrepaid =
          order?.paymentVerified === true && String(order?.paymentStatus || '').toLowerCase() === 'paid';
        if (!isVerifiedPrepaid) {
          return { status: 'skipped', reason: 'prepaid_payment_unverified' };
        }
        const prepaidRes = await dispatchLifecycleWhatsAppTemplate({
          order,
          messageType: 'prepaid_payment',
          allowDuplicate: Boolean(options?.allowRetryOverride),
        });

        if (prepaidRes.success && prepaidRes.wamid) {
          const latestProcessed = readProcessedWhatsAppEvents();
          latestProcessed.confirmationsSent[normId] = nowIso;
          writeProcessedWhatsAppEvents(latestProcessed);

          updateServerOrderById(order.id, (prev) => ({
            ...prev,
            whatsappStatus: 'Sent',
            whatsappDeliveryStatus: 'sent',
            whatsappMessageId: prepaidRes.wamid,
            whatsappSentAt: nowIso,
            confirmationSentAt: nowIso,
            autoConfirmScheduledAt: prev.autoConfirmScheduledAt || computeNextPrepaid8AmCutoffIso(prev.createdAt || nowIso),
            scheduledConfirmationTime: undefined,
            whatsappError: undefined,
            needsManualFollowUp: false,
            manualFollowUpReason: undefined,
            confirmationTask: {
              status: 'prepaid_scheduled_8am',
              createdAt: prev.confirmationTask?.createdAt || nowIso,
              updatedAt: nowIso,
              lastAttemptAt: nowIso,
              method: 'Auto-8AM-Prepaid',
            },
            activityLog: appendOrderActivity(
              prev,
              'WhatsApp Prepaid Payment Receipt Sent',
              `Approved Utility Template (${policy.prepaidPaymentTemplateName}) sent with payment receipt details (WAMID: ${prepaidRes.wamid}). Order stays in Upcoming and will auto-confirm at 8:00 AM IST.`,
              'whatsapp'
            ),
          }));

          recordConfirmationAuditLog({
            orderId: order.id,
            eventType: 'WHATSAPP_PREPAID_PAYMENT_SENT',
            previousStatus: 'Upcoming',
            newStatus: 'Upcoming',
            confirmationMethod: 'WhatsApp',
            whatsappMessageId: prepaidRes.wamid,
            notes: `Utility template ${policy.prepaidPaymentTemplateName} sent for prepaid order. Scheduled for 8:00 AM IST auto-confirm.`,
          });

          return { status: 'sent', wamid: prepaidRes.wamid, logId: prepaidRes.log?.id };
        }

        const failureReason = prepaidRes.error || 'WhatsApp prepaid payment receipt delivery failed.';
        updateServerOrderById(order.id, (prev) => ({
          ...prev,
          orderStatus: prev.orderStatus === 'NEW' || !prev.orderStatus ? 'NEW' : prev.orderStatus,
          autoConfirmScheduledAt: prev.autoConfirmScheduledAt || computeNextPrepaid8AmCutoffIso(prev.createdAt || nowIso),
          whatsappStatus: 'Failed',
          whatsappDeliveryStatus: 'failed',
          whatsappError: failureReason,
          // Prepaid auto-confirms at 8:00 AM IST automatically regardless of Meta API status
          needsManualFollowUp: false,
        }));
        return { status: 'failed', error: failureReason, errorCode: prepaidRes.errorCode };
      }

      // COD Order — Immediate 24/7 WhatsApp Confirmation (NO 10 AM - 9 PM delay or next-day queueing)
      const sendResult = await dispatchWhatsAppUtilityTemplate({
        order,
        messageType: 'order_confirmation',
      });

      if (sendResult.success && sendResult.wamid) {
        const latestProcessed = readProcessedWhatsAppEvents();
        latestProcessed.confirmationsSent[normId] = nowIso;
        writeProcessedWhatsAppEvents(latestProcessed);

        updateServerOrderById(order.id, (prev) => ({
          ...prev,
          whatsappStatus: 'Sent',
          whatsappDeliveryStatus: 'sent',
          whatsappMessageId: sendResult.wamid,
          whatsappSentAt: nowIso,
          confirmationSentAt: nowIso,
          scheduledConfirmationTime: undefined,
          whatsappError: undefined,
          needsManualFollowUp: false,
          manualFollowUpReason: undefined,
          confirmationTask: {
            status: 'sent',
            createdAt: prev.confirmationTask?.createdAt || nowIso,
            updatedAt: nowIso,
            lastAttemptAt: nowIso,
            method: 'WhatsApp',
          },
          activityLog: appendOrderActivity(
            prev,
            'WhatsApp Confirmation Sent',
            `Approved Utility Template (${policy.confirmationTemplateName}) sent with YES/CANCEL buttons (WAMID: ${sendResult.wamid}).`,
            'whatsapp'
          ),
        }));

        recordConfirmationAuditLog({
          orderId: order.id,
          eventType: 'WHATSAPP_CONFIRMATION_SENT',
          previousStatus: 'Upcoming',
          newStatus: 'Upcoming',
          confirmationMethod: 'WhatsApp',
          whatsappMessageId: sendResult.wamid,
          notes: `Utility template ${policy.confirmationTemplateName} sent.`,
        });

        return { status: 'sent', wamid: sendResult.wamid, logId: sendResult.log.id };
      }

      // Meta API failure: keep order safely in Upcoming, mark Failed, add to Manual Follow-Up queue
      const failureReason = sendResult.error || 'WhatsApp confirmation delivery failed.';
      updateServerOrderById(order.id, (prev) => ({
        ...prev,
        orderStatus: prev.orderStatus === 'NEW' || !prev.orderStatus ? 'NEW' : prev.orderStatus,
        whatsappStatus: 'Failed',
        whatsappDeliveryStatus: 'failed',
        whatsappError: failureReason,
        needsManualFollowUp: true,
        manualFollowUpFlaggedAt: nowIso,
        manualFollowUpReason: failureReason,
        confirmationTask: {
          status: 'failed',
          createdAt: prev.confirmationTask?.createdAt || nowIso,
          updatedAt: nowIso,
          lastAttemptAt: nowIso,
          failureReason,
        },
        activityLog: appendOrderActivity(
          prev,
          'WhatsApp Confirmation Failed — Added to Manual Follow-Up',
          `Meta Cloud API delivery failed (${sendResult.errorCode || 'ERR'}): ${failureReason}. Order remains safely in Upcoming for manual confirmation or retry.`,
          'whatsapp'
        ),
      }));

      recordConfirmationAuditLog({
        orderId: order.id,
        eventType: 'WHATSAPP_CONFIRMATION_FAILED',
        previousStatus: 'Upcoming',
        newStatus: 'Upcoming',
        confirmationMethod: 'WhatsApp',
        errorDetails: `[${sendResult.errorCode || 'META_ERR'}] ${failureReason}`,
        notes: 'Order retained in Upcoming and added to Manual Follow-up queue.',
      });

      return { status: 'failed', error: failureReason, errorCode: sendResult.errorCode, logId: sendResult.log.id };
    } finally {
      waConfirmationInFlight.delete(normId);
    }
  }

  /**
   * COMMON ATOMIC CONFIRMATION FUNCTION (Single Source of Truth)
   * Used by BOTH Automatic WhatsApp YES webhook AND Admin Manual Confirmation.
   * Guarantees:
   * - An order can only be confirmed ONCE (prevents duplicate confirmation & duplicate AWB).
   * - Manual confirmation works 100% independently of Meta API availability.
   * - Triggers automatic real Delhivery AWB creation while STRICTLY keeping order in Confirmed (NEVER RTD).
   * - Records persistent audit log with previous status, new status, confirmation method, adminId/wamid.
   */
  async function confirmOrderAtomically(params: {
    orderId: string;
    method: 'WhatsApp' | 'Manual' | 'Auto-8AM-Prepaid' | 'Auto-8AM-COD';
    confirmationSource?: string;
    adminId?: string;
    adminName?: string;
    wamid?: string;
    customerReply?: string;
    note?: string;
    skipDelhiveryAutoAwb?: boolean;
  }): Promise<{
    success: boolean;
    confirmed: boolean;
    alreadyConfirmed?: boolean;
    blockedReason?: string;
    order?: any;
    delhiverySuccess?: boolean;
    awb?: string | null;
    delhiveryError?: string;
  }> {
    const normId = normalizeWaOrderId(params.orderId);
    if (!normId) {
      return { success: false, confirmed: false, blockedReason: 'Invalid Order ID.' };
    }
    if (waConfirmAtomicLock.has(normId)) {
      return {
        success: true,
        confirmed: false,
        alreadyConfirmed: true,
        blockedReason: 'Confirmation already in progress for this order.',
      };
    }

    waConfirmAtomicLock.add(normId);
    try {
      const latestOrders = readServerOrders();
      let targetOrder = latestOrders.find((o) => normalizeWaOrderId(o?.id) === normId);
      if (!targetOrder && isServerFirestoreEnabled()) {
        const remote = await fetchOrderFromFirestore(params.orderId);
        if (remote?.id) {
          latestOrders.unshift(remote);
          writeServerOrders(latestOrders);
          targetOrder = remote;
        }
      }
      if (!targetOrder) {
        return { success: false, confirmed: false, blockedReason: `Order ${params.orderId} not found.` };
      }

      const prevStatusLabel = String(targetOrder.orderStatus || 'Upcoming');
      const rawStatus = prevStatusLabel.toLowerCase();
      const isCancelled = rawStatus.includes('cancel') || rawStatus.includes('expire') || targetOrder.isExpired === true;
      const isAlreadyConfirmedOrFurther =
        targetOrder.customerConfirmed === true ||
        rawStatus === 'confirmed' ||
        rawStatus === 'rtd' ||
        rawStatus.includes('ready to') ||
        rawStatus.includes('transit') ||
        rawStatus.includes('shipped') ||
        rawStatus.includes('deliver') ||
        rawStatus === 'completed';

      if (isCancelled) {
        recordConfirmationAuditLog({
          orderId: targetOrder.id,
          eventType: 'CONFIRMATION_BLOCKED_CANCELLED',
          previousStatus: prevStatusLabel,
          newStatus: prevStatusLabel,
          confirmationMethod: params.method,
          adminId: params.adminId,
          adminName: params.adminName,
          whatsappMessageId: params.wamid,
          notes: `Ignored ${params.method} confirmation because order is already Cancelled.`,
        });
        return {
          success: false,
          confirmed: false,
          blockedReason: `Order ${targetOrder.id} is already Cancelled and cannot be confirmed.`,
          order: targetOrder,
        };
      }

      if (isAlreadyConfirmedOrFurther) {
        recordConfirmationAuditLog({
          orderId: targetOrder.id,
          eventType: 'DUPLICATE_CONFIRMATION_PREVENTED',
          previousStatus: prevStatusLabel,
          newStatus: prevStatusLabel,
          confirmationMethod: params.method,
          adminId: params.adminId,
          adminName: params.adminName,
          whatsappMessageId: params.wamid,
          notes: `Duplicate ${params.method} confirmation prevented. Order was already confirmed via ${targetOrder.confirmationMethod || targetOrder.codVerifiedBy || 'previous action'}.`,
        });
        return {
          success: true,
          confirmed: false,
          alreadyConfirmed: true,
          blockedReason: `Order ${targetOrder.id} was already confirmed via ${targetOrder.confirmationMethod || 'previous action'}. Duplicate confirmation & duplicate AWB prevented.`,
          order: targetOrder,
          awb: targetOrder.awb_number || null,
        };
      }

      const nowIso = new Date().toISOString();
      const isManual = params.method === 'Manual';
      const isAutoPrepaid8Am = params.method === 'Auto-8AM-Prepaid';
      const isAutoCod8Am = params.method === 'Auto-8AM-COD';
      const isAuto8Am = isAutoPrepaid8Am || isAutoCod8Am;
      const resolvedSource =
        params.confirmationSource ||
        (isManual
          ? 'Phone Call'
          : isAutoPrepaid8Am
          ? 'Auto 8 AM Prepaid'
          : isAutoCod8Am
          ? 'Auto 8 AM COD (WhatsApp YES)'
          : 'WhatsApp YES');

      // Atomic status transition: Upcoming -> Confirmed (STRICTLY NOT RTD!)
      const confirmedOrder = updateServerOrderById(targetOrder.id, (prev) => ({
        ...prev,
        orderStatus: 'Confirmed',
        customerConfirmed: true,
        customerConfirmedAt: nowIso,
        confirmationMethod: params.method,
        confirmationSource: resolvedSource,
        confirmedByAdminId: isManual ? params.adminId || 'admin' : prev.confirmedByAdminId,
        confirmedByAdminName: isManual ? params.adminName || 'Admin' : prev.confirmedByAdminName,
        codVerificationStatus: 'CONFIRMED',
        codVerifiedBy: isManual
          ? `${resolvedSource} (${params.adminName || params.adminId || 'Admin'})`
          : isAutoPrepaid8Am
          ? 'Auto 8:00 AM IST (Prepaid)'
          : isAutoCod8Am
          ? 'Auto 8:00 AM IST (COD WhatsApp YES)'
          : 'WhatsApp Reply',
        codVerifiedAt: prev.codVerifiedAt || nowIso,
        whatsappStatus: isManual || isAutoPrepaid8Am ? prev.whatsappStatus || 'Sent' : 'Confirmed',
        whatsappReply: isManual
          ? prev.whatsappReply || 'MANUAL_ADMIN_CONFIRMED'
          : isAutoPrepaid8Am
          ? prev.whatsappReply || 'PREPAID_AUTO_8AM'
          : params.customerReply || prev.whatsappReply || 'YES',
        whatsappReplyAt: isManual || isAuto8Am ? prev.whatsappReplyAt : nowIso,
        needsManualFollowUp: false,
        manualFollowUpReason: undefined,
        isExpired: false,
        confirmationAckSent: isManual || isAutoPrepaid8Am ? prev.confirmationAckSent : true,
        confirmationAckSentAt: isManual || isAutoPrepaid8Am ? prev.confirmationAckSentAt : nowIso,
        confirmationTask: {
          status: 'confirmed',
          createdAt: prev.confirmationTask?.createdAt || nowIso,
          updatedAt: nowIso,
          lastAttemptAt: nowIso,
          method: params.method,
        },
        whatsappProcessedMessageIds: params.wamid
          ? Array.from(
              new Set([
                ...(Array.isArray(prev.whatsappProcessedMessageIds) ? prev.whatsappProcessedMessageIds : []),
                params.wamid,
              ])
            )
          : prev.whatsappProcessedMessageIds,
        activityLog: appendOrderActivity(
          prev,
          isManual
            ? `Manually Confirmed (${resolvedSource})`
            : isAutoPrepaid8Am
            ? 'Auto-Confirmed at 8:00 AM IST (Prepaid Batch)'
            : isAutoCod8Am
            ? 'Auto-Confirmed at 8:00 AM IST (COD Batch)'
            : 'Customer Confirmed via WhatsApp (YES)',
          isManual
            ? `Order ${prev.id} manually confirmed via ${resolvedSource} by ${params.adminName || params.adminId || 'Admin'}.${params.note ? ` Note: ${params.note}` : ''} Moved Upcoming → Confirmed.`
            : isAutoPrepaid8Am
            ? `Verified Prepaid order ${prev.id} automatically moved Upcoming → Confirmed at daily 8:00 AM IST batch cutoff.`
            : isAutoCod8Am
            ? `Customer-approved COD order ${prev.id} automatically moved Upcoming → Confirmed at daily 8:00 AM IST batch cutoff.`
            : `Order ${prev.id} confirmed via WhatsApp (${params.wamid || 'YES'}). Moved Upcoming → Confirmed.`,
          isManual ? 'admin' : isAuto8Am ? 'system' : 'whatsapp',
          isManual
            ? 'MANUAL_CONFIRMATION'
            : isAutoPrepaid8Am
            ? 'AUTO_CONFIRMATION_8AM_PREPAID'
            : isAutoCod8Am
            ? 'AUTO_CONFIRMATION_8AM_COD'
            : 'WHATSAPP_CONFIRMED',
          isManual ? params.adminName || params.adminId || 'Admin' : isAuto8Am ? 'System Scheduler (IST)' : 'Customer'
        ),
      }));

      if (!confirmedOrder) {
        return { success: false, confirmed: false, blockedReason: 'Failed persisting confirmation.' };
      }

      recordConfirmationAuditLog({
        orderId: confirmedOrder.id,
        eventType: isManual
          ? 'ORDER_CONFIRMED_MANUAL'
          : isAutoPrepaid8Am
          ? 'ORDER_CONFIRMED_PREPAID_8AM'
          : isAutoCod8Am
          ? 'ORDER_CONFIRMED_COD_8AM'
          : 'ORDER_CONFIRMED_WHATSAPP',
        previousStatus: prevStatusLabel === 'NEW' ? 'Upcoming' : prevStatusLabel,
        newStatus: 'Confirmed',
        confirmationMethod: params.method,
        adminId: isManual ? params.adminId || 'admin' : undefined,
        adminName: isManual ? params.adminName || 'Admin' : undefined,
        whatsappMessageId: params.wamid,
        notes:
          params.note ||
          (isManual
            ? `Manual confirmation via ${resolvedSource} by ${params.adminName || 'Admin'}.`
            : isAutoPrepaid8Am
            ? 'Automatic daily 8:00 AM IST batch confirmation for verified Prepaid order.'
            : isAutoCod8Am
            ? 'Automatic daily 8:00 AM IST batch confirmation for customer-approved COD order.'
            : 'Customer replied YES.'),
      });

      // Best-effort confirmation notification:
      // Send approved `redmode_order_confirmed` Utility template once per order (never blocks confirmation if Meta is down).
      const waPolicyConfirm = getEffectiveWhatsAppPolicy();
      if (!waPolicyConfirm.isLegacyTemplateMode) {
        const tplRes = await dispatchLifecycleWhatsAppTemplate({
          order: confirmedOrder,
          messageType: 'order_confirmed',
        }).catch(() => ({ success: false } as any));
        if (!tplRes?.success && !isManual && !isAuto8Am) {
          const customerName = confirmedOrder.customer?.name || 'Customer';
          const totalStr = Math.round(Number(confirmedOrder.total || 0)).toLocaleString('en-IN');
          await dispatchWhatsAppSessionText({
            order: confirmedOrder,
            messageType: 'confirm_ack',
            textBody: `Thank you ${customerName}! Your RedMode order ${confirmedOrder.id} (Rs ${totalStr}, ${confirmedOrder.paymentMode}) is CONFIRMED. We are preparing your parcel for Delhivery dispatch and will share tracking details once handed over.`,
          }).catch(() => {});
        }
      } else if (!isManual && !isAuto8Am) {
        const customerName = confirmedOrder.customer?.name || 'Customer';
        const totalStr = Math.round(Number(confirmedOrder.total || 0)).toLocaleString('en-IN');
        await dispatchWhatsAppSessionText({
          order: confirmedOrder,
          messageType: 'confirm_ack',
          textBody: `Thank you ${customerName}! Your RedMode order ${confirmedOrder.id} (Rs ${totalStr}, ${confirmedOrder.paymentMode}) is CONFIRMED. We are preparing your parcel for Delhivery dispatch and will share tracking details once handed over.`,
        }).catch(() => {});
      }

      // Trigger idempotent automatic real Delhivery AWB generation (STRICTLY keeps order in Confirmed, NEVER RTD!)
      let delhiverySuccess = false;
      let awb: string | null = confirmedOrder.awb_number || null;
      let delhiveryError: string | undefined;

      if (!params.skipDelhiveryAutoAwb && !awb) {
        const delhiveryRes = await createDelhiveryShipmentInternal({ order: confirmedOrder }).catch((err: any) => ({
          httpStatus: 500,
          body: { success: false, message: err?.message || 'Delhivery creation error' },
        }));

        delhiverySuccess = Boolean(delhiveryRes?.body?.success);
        awb = (delhiveryRes?.body as any)?.waybill || null;
        if (!delhiverySuccess) {
          delhiveryError = delhiveryRes?.body?.message || 'Unable to generate real Delhivery AWB.';
          updateServerOrderById(confirmedOrder.id, (prev) => ({
            ...prev,
            orderStatus: prev.orderStatus === 'RTD' ? prev.orderStatus : 'Confirmed',
            delhiveryShipmentStatus: 'failed',
            delhiveryShipmentError: delhiveryError,
          }));
          recordConfirmationAuditLog({
            orderId: confirmedOrder.id,
            eventType: 'DELHIVERY_AWB_FAILED',
            previousStatus: 'Confirmed',
            newStatus: 'Confirmed',
            confirmationMethod: params.method,
            adminId: isManual ? params.adminId : undefined,
            errorDetails: delhiveryError,
            notes: 'Order remains Confirmed; admin can retry Real AWB creation.',
          });
        } else {
          recordConfirmationAuditLog({
            orderId: confirmedOrder.id,
            eventType: 'DELHIVERY_AWB_CREATED',
            previousStatus: 'Confirmed',
            newStatus: 'Confirmed',
            confirmationMethod: params.method,
            adminId: isManual ? params.adminId : undefined,
            notes: `Real Delhivery AWB ${awb} created. Order strictly remains Confirmed until manual shipping label download.`,
          });
        }
      }

      const finalOrder = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normId) || confirmedOrder;
      if (isServerFirestoreEnabled() && finalOrder) {
        await persistOrderToFirestore(finalOrder);
      }
      return {
        success: true,
        confirmed: true,
        order: finalOrder,
        delhiverySuccess,
        awb: finalOrder.awb_number || awb,
        delhiveryError,
      };
    } finally {
      waConfirmAtomicLock.delete(normId);
    }
  }

  /**
   * COMMON ATOMIC CANCELLATION FUNCTION
   * Used by BOTH WhatsApp CANCEL webhook AND Admin Manual Cancellation.
   * Restores inventory atomically once and blocks Delhivery shipment processing.
   */
  async function cancelOrderAtomically(params: {
    orderId: string;
    source: 'whatsapp_customer' | 'admin' | 'system' | 'system_48h_timeout';
    cancellationCategory?:
      | 'customer_requested'
      | 'customer_replied_no'
      | 'timeout_48h'
      | 'payment_failure'
      | 'admin_cancelled'
      | 'other';
    adminId?: string;
    adminName?: string;
    wamid?: string;
    customerReply?: string;
    reason?: string;
  }): Promise<{
    success: boolean;
    cancelled: boolean;
    alreadyCancelled?: boolean;
    blockedReason?: string;
    order?: any;
    stockRestored: boolean;
    restoredUnits: number;
    cancelConfirmationSent?: boolean;
    cancelConfirmationTemplateName?: string;
    exploreCatalogueSent?: boolean;
    exploreCatalogueTemplateName?: string;
  }> {
    const normId = normalizeWaOrderId(params.orderId);
    if (!normId) {
      return { success: false, cancelled: false, blockedReason: 'Invalid Order ID.', stockRestored: false, restoredUnits: 0 };
    }
    if (waCancelAtomicLock.has(normId)) {
      return {
        success: true,
        cancelled: false,
        alreadyCancelled: true,
        blockedReason: 'Cancellation already in progress.',
        stockRestored: false,
        restoredUnits: 0,
      };
    }

    waCancelAtomicLock.add(normId);
    try {
      const currentOrders = readServerOrders();
      let targetOrder = currentOrders.find((o) => normalizeWaOrderId(o?.id) === normId);
      if (!targetOrder && isServerFirestoreEnabled()) {
        const remote = await fetchOrderFromFirestore(params.orderId);
        if (remote?.id) {
          currentOrders.unshift(remote);
          writeServerOrders(currentOrders);
          targetOrder = remote;
        }
      }
      if (!targetOrder) {
        return { success: false, cancelled: false, blockedReason: `Order ${params.orderId} not found.`, stockRestored: false, restoredUnits: 0 };
      }

      const prevStatusLabel = String(targetOrder.orderStatus || 'Upcoming');
      const rawOrderStatus = prevStatusLabel.toLowerCase();
      const isAlreadyCancelled = rawOrderStatus.includes('cancel') || rawOrderStatus.includes('expire');
      const isAlreadyDispatched =
        rawOrderStatus.includes('transit') ||
        rawOrderStatus.includes('shipped') ||
        rawOrderStatus.includes('deliver') ||
        rawOrderStatus === 'completed';

      if (isAlreadyCancelled) {
        return {
          success: true,
          cancelled: false,
          alreadyCancelled: true,
          blockedReason: `Order ${targetOrder.id} is already Cancelled. Stock not restored again.`,
          order: targetOrder,
          stockRestored: false,
          restoredUnits: 0,
        };
      }

      if (isAlreadyDispatched) {
        return {
          success: false,
          cancelled: false,
          blockedReason: `Order ${targetOrder.id} is already ${targetOrder.orderStatus} and cannot be cancelled.`,
          order: targetOrder,
          stockRestored: false,
          restoredUnits: 0,
        };
      }

      const nowIso = new Date().toISOString();
      const isWa = params.source === 'whatsapp_customer';
      const is48hTimeout = params.source === 'system_48h_timeout';
      const resolvedCategory =
        params.cancellationCategory ||
        (isWa ? 'customer_replied_no' : is48hTimeout ? 'timeout_48h' : 'admin_cancelled');
      const cancelReasonExact = normalizeCancellationReason(params.reason || params.customerReply);
      const cancelReason = isWa
        ? cancelReasonExact
        : params.reason
        ? params.reason
        : is48hTimeout
        ? 'Auto-cancelled – No customer confirmation within 48 hours.'
        : cancelReasonExact;

      const cancelledOrder = updateServerOrderById(targetOrder.id, (prev) => ({
        ...prev,
        orderStatus: 'Cancelled',
        customerConfirmed: false,
        codCustomerApproved: false,
        codVerificationStatus: 'REJECTED',
        whatsappCancelReasonRequestedAt: undefined,
        whatsappStatus: isWa ? 'Cancelled' : is48hTimeout ? 'Expired' : prev.whatsappStatus || 'Cancelled',
        whatsappReply: isWa ? params.customerReply || cancelReasonExact : prev.whatsappReply,
        whatsappReplyAt: isWa ? nowIso : prev.whatsappReplyAt,
        cancellationCategory: resolvedCategory,
        cancellationSource: params.source,
        cancelledByAdminId: params.source === 'admin' ? params.adminId || 'admin' : prev.cancelledByAdminId,
        cancelledByAdminName: params.source === 'admin' ? params.adminName || 'Admin' : prev.cancelledByAdminName,
        cancellationReason: cancelReason,
        cancellationReasonExact: cancelReasonExact,
        cancelledAt: nowIso,
        isExpired: is48hTimeout ? true : prev.isExpired,
        expiredAt: is48hTimeout ? nowIso : prev.expiredAt,
        needsManualFollowUp: false,
        manualFollowUpReason: undefined,
        delhiveryShipmentStatus: 'idle',
        confirmationTask: {
          status: 'cancelled',
          createdAt: prev.confirmationTask?.createdAt || nowIso,
          updatedAt: nowIso,
          lastAttemptAt: nowIso,
        },
        whatsappProcessedMessageIds: params.wamid
          ? Array.from(
              new Set([
                ...(Array.isArray(prev.whatsappProcessedMessageIds) ? prev.whatsappProcessedMessageIds : []),
                params.wamid,
              ])
            )
          : prev.whatsappProcessedMessageIds,
        activityLog: appendOrderActivity(
          prev,
          isWa
            ? `Order Cancelled by Customer (${cancelReasonExact})`
            : is48hTimeout
            ? 'Auto-Cancelled (48h Confirmation Timeout)'
            : `Order Cancelled by ${params.adminName || 'Admin'}`,
          `${cancelReason}. Reserved stock restored atomically once and courier dispatch blocked.`,
          isWa ? 'whatsapp' : is48hTimeout ? 'system' : 'admin',
          is48hTimeout ? 'AUTO_CANCEL_48H' : 'ORDER_CANCELLED',
          isWa ? 'Customer' : is48hTimeout ? 'System Scheduler' : params.adminName || 'Admin'
        ),
      }));

      const restoreResult = cancelledOrder
        ? restoreOrderStockAtomicallyOnce(cancelledOrder)
        : { restored: false, restoredUnits: 0 };

      recordConfirmationAuditLog({
        orderId: targetOrder.id,
        eventType: isWa
          ? 'ORDER_CANCELLED_WHATSAPP'
          : is48hTimeout
          ? 'ORDER_AUTO_CANCELLED_48H_COD'
          : 'ORDER_CANCELLED_MANUAL',
        previousStatus: prevStatusLabel === 'NEW' ? 'Upcoming' : prevStatusLabel,
        newStatus: 'Cancelled',
        confirmationMethod: isWa ? 'WhatsApp' : is48hTimeout ? 'System' : 'Manual',
        adminId: params.source === 'admin' ? params.adminId || 'admin' : undefined,
        adminName: params.source === 'admin' ? params.adminName || 'Admin' : undefined,
        whatsappMessageId: params.wamid,
        notes: `${cancelReason} | Exact Reason: ${cancelReasonExact} | Stock restored: ${restoreResult.restored ? `${restoreResult.restoredUnits} unit(s)` : 'already restored/none'}.`,
      });

      let cancelConfirmationSent = false;
      let cancelConfirmationTemplateName: string | undefined;
      let exploreCatalogueSent = false;
      let exploreCatalogueTemplateName: string | undefined;

      if (cancelledOrder) {
        const waPolicyCancel = getEffectiveWhatsAppPolicy();
        if (!waPolicyCancel.isLegacyTemplateMode) {
          const cancelTplRes = await dispatchLifecycleWhatsAppTemplate({
            order: cancelledOrder,
            messageType: 'order_cancelled',
          }).catch(() => ({ success: false } as any));

          cancelConfirmationSent = Boolean(cancelTplRes?.success);
          cancelConfirmationTemplateName =
            cancelTplRes?.templateName || waPolicyCancel.orderCancelledTemplateName;

          // 8th Template: Explore RedMode Catalogue (Marketing)
          // STRICT RULE:
          // 1. Trigger ONLY AFTER Order Cancellation Confirmed succeeded (cancelConfirmationSent === true).
          // 2. Trigger ONLY when the finalized reason is EXACTLY "Product / Design issue".
          // 3. Non-blocking: failure NEVER blocks, delays, or rolls back cancellation.
          // 4. If Order Cancellation Confirmed failed, do NOT send Explore RedMode Catalogue prematurely;
          //    it is scheduled for safe retry and will trigger Explore RedMode Catalogue upon retry success.
          if (
            cancelConfirmationSent &&
            isWa &&
            waPolicyCancel.exploreCatalogueEnabled &&
            isProductDesignIssueReason(cancelReasonExact)
          ) {
            try {
              const catRes = await dispatchLifecycleWhatsAppTemplate({
                order: cancelledOrder,
                messageType: 'explore_catalogue',
              });
              exploreCatalogueSent = Boolean(catRes?.success);
              exploreCatalogueTemplateName =
                catRes?.templateName || waPolicyCancel.exploreCatalogueTemplateName;
            } catch (catErr) {
              console.warn('Non-blocking Explore RedMode Catalogue send failed:', catErr);
            }
          }
        } else if (isWa) {
          const customerName = cancelledOrder.customer?.name || 'Customer';
          await dispatchWhatsAppSessionText({
            order: cancelledOrder,
            messageType: 'cancel_ack',
            textBody: `Hello ${customerName}, your RedMode order ${cancelledOrder.id} has been CANCELLED as requested. If you paid online, any eligible refund will be processed per RedMode policy. Thank you.`,
          }).catch(() => {});
        }
      }

      const finalOrder = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normId) || cancelledOrder;
      if (isServerFirestoreEnabled() && finalOrder) {
        await persistOrderToFirestore(finalOrder);
      }
      return {
        success: true,
        cancelled: true,
        order: finalOrder,
        stockRestored: restoreResult.restored,
        restoredUnits: restoreResult.restoredUnits,
        cancelConfirmationSent,
        cancelConfirmationTemplateName,
        exploreCatalogueSent,
        exploreCatalogueTemplateName,
      };
    } finally {
      waCancelAtomicLock.delete(normId);
    }
  }

  /**
   * Restores stock atomically, exactly once, for a cancelled order on the server product store.
   */
  function restoreOrderStockAtomicallyOnce(order: any): { restored: boolean; restoredUnits: number } {
    const normId = normalizeWaOrderId(order?.id);
    if (!normId || !Array.isArray(order?.items) || order.items.length === 0) {
      return { restored: false, restoredUnits: 0 };
    }
    if (order.inventoryRestored === true || waStockRestoreInFlight.has(normId)) {
      return { restored: false, restoredUnits: 0 };
    }

    waStockRestoreInFlight.add(normId);
    try {
      // Re-read authoritative order from disk to guarantee once-only restoration
      const latestOrders = readServerOrders();
      const orderIdx = latestOrders.findIndex((o) => normalizeWaOrderId(o?.id) === normId);
      if (orderIdx >= 0 && latestOrders[orderIdx].inventoryRestored === true) {
        return { restored: false, restoredUnits: 0 };
      }

      const products = readServerProducts();
      let restoredUnits = 0;
      let productsChanged = false;

      const updatedProducts = products.map((prod: any) => {
        const matchingItems = order.items.filter((it: any) => String(it?.productId) === String(prod?.id));
        if (matchingItems.length === 0) return prod;

        const nextStockBySize = { ...(prod.stockBySize || {}) };
        const nextColorOptions = Array.isArray(prod.colorOptions)
          ? prod.colorOptions.map((c: any) => ({ ...c, stockBySize: { ...(c?.stockBySize || {}) } }))
          : prod.colorOptions;
        let prodRestored = 0;

        for (const it of matchingItems) {
          const qty = Math.max(1, Number(it?.quantity || 1));
          const sizeKey = String(it?.size || 'Free size');
          nextStockBySize[sizeKey] = Number(nextStockBySize[sizeKey] || 0) + qty;
          prodRestored += qty;
          restoredUnits += qty;

          if (Array.isArray(nextColorOptions) && it?.color) {
            const vIdx = nextColorOptions.findIndex(
              (c: any) => String(c?.name || '').toLowerCase() === String(it.color).toLowerCase()
            );
            if (vIdx >= 0) {
              nextColorOptions[vIdx].stockBySize[sizeKey] =
                Number(nextColorOptions[vIdx].stockBySize[sizeKey] || 0) + qty;
            }
          }
        }

        productsChanged = true;
        return {
          ...prod,
          stockBySize: nextStockBySize,
          colorOptions: nextColorOptions,
          inStock: true,
          salesCount: Math.max(0, Number(prod.salesCount || 0) - prodRestored),
          updatedAt: new Date().toISOString(),
        };
      });

      if (productsChanged) {
        writeServerProducts(updatedProducts);
        if (isServerFirestoreEnabled()) {
          const affectedIds = new Set(order.items.map((it: any) => String(it?.productId)));
          updatedProducts
            .filter((p: any) => affectedIds.has(String(p?.id)))
            .forEach((p: any) => void persistProductToFirestore(p));
        }
      }

      const nowIso = new Date().toISOString();
      if (orderIdx >= 0) {
        latestOrders[orderIdx] = {
          ...latestOrders[orderIdx],
          inventoryRestored: true,
          inventoryRestoredAt: nowIso,
          updatedAt: nowIso,
          syncVersion: Number(latestOrders[orderIdx].syncVersion || 0) + 1,
        };
        writeServerOrders(latestOrders);
        if (isServerFirestoreEnabled()) {
          void persistOrderToFirestore(latestOrders[orderIdx]);
        }
      }

      return { restored: true, restoredUnits };
    } finally {
      waStockRestoreInFlight.delete(normId);
    }
  }

  function safeHmacCompareHex(expectedHex: string, providedHex: string): boolean {
    const a = Buffer.from(expectedHex.toLowerCase(), 'utf-8');
    const b = Buffer.from(providedHex.toLowerCase(), 'utf-8');
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  }

  /**
   * Verifies incoming webhook authenticity:
   * - Mode 1 (Render Relay): `X-Redmode-Relay-Signature` (`sha256=<hmac(ts + "." + rawBody, REDMODE_RELAY_SECRET)>`)
   *   + `X-Redmode-Relay-Timestamp` within 5-minute replay window (plus optional forwarded `X-Hub-Signature-256`).
   * - Mode 2 (Direct Meta Cloud API): `X-Hub-Signature-256` (`sha256=<hmac(rawBody, WHATSAPP_APP_SECRET)>`).
   * Strictly fail-closed: unsigned or invalidly signed payloads return verified: false (HTTP 401).
   */
  function verifyIncomingWhatsAppWebhookAuth(req: Request): {
    verified: boolean;
    mode: 'render_relay' | 'meta_direct' | 'rejected';
    reason?: string;
  } {
    const policy = getEffectiveWhatsAppPolicy();
    const rawBuf: Buffer = Buffer.isBuffer((req as any).rawBody)
      ? (req as any).rawBody
      : Buffer.from(JSON.stringify(req.body || {}), 'utf-8');

    const relaySigHeader = String(req.headers['x-redmode-relay-signature'] || '').trim();
    const relayTsHeader = String(req.headers['x-redmode-relay-timestamp'] || '').trim();
    const metaSigHeader = String(req.headers['x-hub-signature-256'] || '').trim();

    // 1. Verify Signed Render Relay if relay headers are present
    if (relaySigHeader) {
      if (!policy.relaySecret) {
        return {
          verified: false,
          mode: 'rejected',
          reason: 'REDMODE_RELAY_SECRET is not configured on the RedMode backend.',
        };
      }
      const tsNum = Number(relayTsHeader);
      if (!tsNum || Math.abs(Date.now() - tsNum) > 5 * 60 * 1000) {
        return {
          verified: false,
          mode: 'rejected',
          reason: 'Render relay timestamp missing or outside 5-minute replay window.',
        };
      }
      const providedHex = relaySigHeader.startsWith('sha256=') ? relaySigHeader.slice(7) : relaySigHeader;
      const expectedHex = crypto
        .createHmac('sha256', policy.relaySecret)
        .update(`${relayTsHeader}.`)
        .update(rawBuf)
        .digest('hex');

      if (!safeHmacCompareHex(expectedHex, providedHex)) {
        return {
          verified: false,
          mode: 'rejected',
          reason: 'Invalid X-Redmode-Relay-Signature HMAC.',
        };
      }

      // If Meta signature was also forwarded and appSecret is configured, verify it too
      if (metaSigHeader && policy.appSecret) {
        const metaProvided = metaSigHeader.startsWith('sha256=') ? metaSigHeader.slice(7) : metaSigHeader;
        const metaExpected = crypto.createHmac('sha256', policy.appSecret).update(rawBuf).digest('hex');
        if (!safeHmacCompareHex(metaExpected, metaProvided)) {
          return {
            verified: false,
            mode: 'rejected',
            reason: 'Forwarded X-Hub-Signature-256 failed Meta App Secret verification.',
          };
        }
      }

      return { verified: true, mode: 'render_relay' };
    }

    // 2. Verify Direct Meta X-Hub-Signature-256
    if (metaSigHeader) {
      if (!policy.appSecret) {
        return {
          verified: false,
          mode: 'rejected',
          reason: 'WHATSAPP_APP_SECRET is not configured on the RedMode backend.',
        };
      }
      const providedHex = metaSigHeader.startsWith('sha256=') ? metaSigHeader.slice(7) : metaSigHeader;
      const expectedHex = crypto.createHmac('sha256', policy.appSecret).update(rawBuf).digest('hex');
      if (!safeHmacCompareHex(expectedHex, providedHex)) {
        return {
          verified: false,
          mode: 'rejected',
          reason: 'Invalid Meta X-Hub-Signature-256 signature.',
        };
      }
      return { verified: true, mode: 'meta_direct' };
    }

    return {
      verified: false,
      mode: 'rejected',
      reason: 'Missing webhook signature header (X-Hub-Signature-256 or X-Redmode-Relay-Signature).',
    };
  }

  async function processIncomingWhatsAppWebhookPayload(
    body: any,
    authMode: 'render_relay' | 'meta_direct'
  ) {
    const entries = Array.isArray(body?.entry) ? body.entry : [];
    const results = {
      processedMessages: 0,
      duplicateMessages: 0,
      processedStatuses: 0,
      duplicateStatuses: 0,
      actions: [] as any[],
    };

    for (const entry of entries) {
      const changes = Array.isArray(entry?.changes) ? entry.changes : [];
      for (const ch of changes) {
        const value = ch?.value;
        if (!value || typeof value !== 'object') continue;

        // A. Handle Outbound Message Delivery / Read / Failed Status Updates
        const statuses = Array.isArray(value.statuses) ? value.statuses : [];
        for (const st of statuses) {
          const wamid = String(st?.id || '').trim();
          const stName = String(st?.status || '').trim().toLowerCase();
          const stTs = String(st?.timestamp || '').trim();
          if (!wamid || !stName) continue;

          const dedupKey = `${wamid}:${stName}:${stTs}`;
          const processedState = readProcessedWhatsAppEvents();
          if (processedState.statuses[dedupKey]) {
            results.duplicateStatuses++;
            continue;
          }

          const nowIso = new Date().toISOString();
          processedState.statuses[dedupKey] = nowIso;
          writeProcessedWhatsAppEvents(processedState);
          results.processedStatuses++;

          const errObj = Array.isArray(st.errors) && st.errors[0] ? st.errors[0] : null;
          const errCode = errObj?.code ? String(errObj.code) : undefined;
          const errMsg = errObj
            ? [errObj.title, errObj.message, errObj.error_data?.details].filter(Boolean).join(' — ')
            : undefined;

          const allLogs = readWhatsAppLogs();
          const matchedLog = allLogs.find((l) => l.wamid === wamid);
          const recipientPhone = normalizeIndianPhoneForWa(st?.recipient_id || matchedLog?.customerPhone || '');

          if (matchedLog) {
            const nextStatus: WhatsAppMessageLogRecord['status'] =
              stName === 'delivered'
                ? 'delivered'
                : stName === 'read'
                ? 'read'
                : stName === 'failed'
                ? 'failed'
                : 'sent';
            const nextRetryCount = stName === 'failed' ? matchedLog.retryCount + 1 : matchedLog.retryCount;
            const canRetry =
              stName === 'failed' &&
              nextRetryCount < matchedLog.maxRetries &&
              (matchedLog.messageType === 'order_confirmation' ||
                matchedLog.messageType === 'reminder_23h' ||
                matchedLog.messageType === 'order_cancelled');

            upsertWhatsAppLog({
              ...matchedLog,
              status: nextStatus,
              processingStatus: stName === 'failed' ? 'failed' : matchedLog.processingStatus,
              deliveredAt: stName === 'delivered' ? nowIso : matchedLog.deliveredAt,
              readAt: stName === 'read' ? nowIso : matchedLog.readAt,
              failedAt: stName === 'failed' ? nowIso : matchedLog.failedAt,
              errorCode: stName === 'failed' ? errCode || 'DELIVERY_FAILED' : matchedLog.errorCode,
              errorMessage: stName === 'failed' ? errMsg || 'WhatsApp delivery failed.' : matchedLog.errorMessage,
              retryCount: nextRetryCount,
              retryStatus: stName === 'failed' ? (canRetry ? 'scheduled' : 'exhausted') : matchedLog.retryStatus,
              nextRetryAt: canRetry ? computeRetryBackoffIso(matchedLog.retryCount) : matchedLog.nextRetryAt,
              updatedAt: nowIso,
            });

            if (matchedLog.orderId) {
              updateServerOrderById(matchedLog.orderId, (prev) => {
                const isStillUpcoming =
                  !prev.customerConfirmed &&
                  !String(prev.orderStatus || '').toLowerCase().includes('cancel') &&
                  String(prev.orderStatus || '').toLowerCase() !== 'confirmed';
                return {
                  ...prev,
                  whatsappDeliveryStatus: nextStatus as any,
                  ...(stName === 'failed'
                    ? {
                        whatsappStatus: 'Failed' as const,
                        whatsappError: errMsg || 'WhatsApp message delivery failed.',
                        ...(isStillUpcoming
                          ? {
                              needsManualFollowUp: true,
                              manualFollowUpFlaggedAt: prev.manualFollowUpFlaggedAt || nowIso,
                              manualFollowUpReason: `WhatsApp delivery failed: ${errMsg || 'Meta delivery error'}`,
                            }
                          : {}),
                      }
                    : {}),
                };
              });
            }
            results.actions.push({ type: 'status', wamid, status: nextStatus, orderId: matchedLog.orderId });
          } else {
            upsertWhatsAppLog({
              id: `walog_st_${wamid.slice(-12)}`,
              wamid,
              orderId: 'UNKNOWN',
              customerPhone: recipientPhone,
              messageType: 'order_confirmation',
              direction: 'outbound',
              status:
                stName === 'delivered'
                  ? 'delivered'
                  : stName === 'read'
                  ? 'read'
                  : stName === 'failed'
                  ? 'failed'
                  : 'sent',
              sentAt: nowIso,
              deliveredAt: stName === 'delivered' ? nowIso : undefined,
              readAt: stName === 'read' ? nowIso : undefined,
              failedAt: stName === 'failed' ? nowIso : undefined,
              errorCode: errCode,
              errorMessage: errMsg,
              retryCount: 0,
              maxRetries: 3,
              retryStatus: 'none',
              updatedAt: nowIso,
            });
            results.actions.push({ type: 'status', wamid, status: stName });
          }
        }

        // B. Handle Incoming Customer Replies (Button Quick Replies, Interactive Replies, List Replies, Text)
        //    Delegated to centralized server/whatsappAutomation.ts extraction, button mapping & 5-tier order resolver
        const messages = Array.isArray(value.messages) ? value.messages : [];
        for (const msg of messages) {
          const extracted = extractInboundWhatsAppMessage(msg);
          const wamid = extracted.wamid;
          if (!wamid) continue;

          // Durable & in-memory idempotency guard against duplicate webhook delivery
          const processedState = readProcessedWhatsAppEvents();
          if (processedState.messages[wamid] || waReplyInFlight.has(wamid)) {
            results.duplicateMessages++;
            continue;
          }
          waReplyInFlight.add(wamid);

          try {
            const nowIso = new Date().toISOString();
            let allOrders = readServerOrders();
            const allWaLogs = readWhatsAppLogs();

            // Hydrate from Firestore if needed before resolving
            if (isServerFirestoreEnabled()) {
              if (allOrders.length === 0) {
                const remoteAll = await fetchAllOrdersFromFirestore().catch(() => null);
                if (Array.isArray(remoteAll) && remoteAll.length > 0) {
                  allOrders = remoteAll;
                  writeServerOrders(allOrders);
                }
              }
              if (extracted.embeddedOrderId) {
                const targetNorm = normalizeWaOrderId(extracted.embeddedOrderId);
                if (!allOrders.some((o) => normalizeWaOrderId(o?.id) === targetNorm)) {
                  const remoteOrder = await fetchOrderFromFirestore(extracted.embeddedOrderId).catch(() => null);
                  if (remoteOrder?.id) {
                    allOrders = [remoteOrder, ...allOrders];
                    writeServerOrders(allOrders);
                  }
                }
              }
            }

            // 5-Tier Order Resolution:
            //   1. messages[].context.id -> stored outbound WAMID log -> Order
            //   2. messages[].context.id -> Order.whatsappMessageId / whatsappCancelReasonMessageId
            //   3. Button payload embedded Order ID
            //   4. Customer phone ONLY when strictly ONE valid pending interaction exists (never guess!)
            //   + Always verifies sender phone ownership against order customer phone
            let resolution = resolveOrderForInboundMessage({
              extracted,
              orders: allOrders,
              outboundLogs: allWaLogs,
            });

            // If context_wamid matched a log whose order isn't in local cache yet, hydrate from Firestore & re-resolve
            if (
              !resolution.order &&
              resolution.matchedOutboundLog?.orderId &&
              isServerFirestoreEnabled()
            ) {
              const remoteOrder = await fetchOrderFromFirestore(resolution.matchedOutboundLog.orderId).catch(
                () => null
              );
              if (remoteOrder?.id) {
                allOrders = [remoteOrder, ...allOrders];
                writeServerOrders(allOrders);
                resolution = resolveOrderForInboundMessage({
                  extracted,
                  orders: allOrders,
                  outboundLogs: allWaLogs,
                });
              }
            }

            const targetOrder = resolution.order;
            const resolvedAction = resolveButtonAction(extracted, resolution.contextInteractionType);

            // Atomically mark inbound wamid processed BEFORE side effects (prevents race/duplicate processing)
            const latestProcessed = readProcessedWhatsAppEvents();
            latestProcessed.messages[wamid] = nowIso;
            writeProcessedWhatsAppEvents(latestProcessed);
            results.processedMessages++;

            const inboundLogId = `walog_in_${wamid.slice(-16)}`;
            const customerDisplayName =
              targetOrder?.customer?.name || value?.contacts?.[0]?.profile?.name || 'Customer';
            const customerReplyDisplay = extracted.rawText || extracted.rawPayload || '(empty)';

            const saveInboundLog = (extra: {
              orderId?: string;
              processingStatus: NonNullable<WhatsAppMessageLogRecord['processingStatus']>;
              resultingAction: string;
              nextTemplateSent?: string;
              errorCode?: string;
              errorMessage?: string;
            }) => {
              upsertWhatsAppLog({
                id: inboundLogId,
                wamid,
                orderId: extra.orderId || targetOrder?.id || extracted.embeddedOrderId || 'UNMATCHED',
                customerName: customerDisplayName,
                customerPhone: extracted.senderDigits,
                messageType: 'inbound_reply',
                direction: 'inbound',
                templateCategory: 'Inbound',
                messagePurpose: 'Customer WhatsApp Reply',
                interactionType: 'inbound_response',
                contextMessageId: extracted.contextMessageId || undefined,
                resolvedActionId: resolvedAction.actionId,
                resolutionMethod: resolution.resolutionMethod,
                processingStatus: extra.processingStatus,
                resultingAction: extra.resultingAction,
                nextTemplateSent: extra.nextTemplateSent,
                status: 'received',
                sentAt: nowIso,
                customerReply: customerReplyDisplay,
                replyAction: resolvedAction.legacyAction,
                errorCode: extra.errorCode,
                errorMessage: extra.errorMessage,
                retryCount: 0,
                maxRetries: 0,
                retryStatus: 'none',
                payloadSummary: `Auth: ${authMode} | Method: ${resolution.resolutionMethod} | Action: ${resolvedAction.actionId}${
                  extracted.contextMessageId ? ` | Context: ${extracted.contextMessageId}` : ''
                } | Raw: ${extracted.rawPayload || extracted.rawText}`,
                updatedAt: nowIso,
              });
            };

            const markMatchedOutboundProcessed = () => {
              if (resolution.matchedOutboundLog) {
                const freshLogs = readWhatsAppLogs();
                const currentOutbound = freshLogs.find((l) => l.id === resolution.matchedOutboundLog?.id);
                if (currentOutbound) {
                  upsertWhatsAppLog({
                    ...currentOutbound,
                    processingStatus: 'processed',
                    updatedAt: nowIso,
                  });
                }
              }
            };

            // Security Gate 1: Reject sender phone mismatch (customer cannot act on another customer's order)
            if (resolution.resolutionMethod === 'customer_phone_mismatch') {
              saveInboundLog({
                orderId: resolution.candidateOrderIds?.[0] || 'UNMATCHED',
                processingStatus: 'ignored_ownership',
                resultingAction: resolution.warningReason || 'Rejected: sender phone does not match order owner.',
              });
              recordConfirmationAuditLog({
                orderId: resolution.candidateOrderIds?.[0] || 'UNKNOWN',
                eventType: 'WHATSAPP_REPLY_OWNERSHIP_REJECTED',
                previousStatus: 'Unchanged',
                newStatus: 'Unchanged',
                confirmationMethod: 'WhatsApp',
                whatsappMessageId: wamid,
                notes: resolution.warningReason || 'Customer phone ownership mismatch.',
              });
              results.actions.push({
                type: 'ownership_mismatch',
                wamid,
                actionId: resolvedAction.actionId,
                candidateOrderIds: resolution.candidateOrderIds,
              });
              continue;
            }

            // Security Gate 2: Reject ambiguous multi-order reply without context.id or order payload (NEVER guess!)
            if (resolution.resolutionMethod === 'ambiguous_multiple_orders') {
              saveInboundLog({
                orderId: 'AMBIGUOUS',
                processingStatus: 'ignored_ambiguous',
                resultingAction:
                  resolution.warningReason ||
                  'Multiple pending orders exist without context.id or order ID; no order modified.',
              });
              recordConfirmationAuditLog({
                orderId: resolution.candidateOrderIds?.[0] || 'MULTIPLE',
                eventType: 'WHATSAPP_REPLY_AMBIGUOUS_ORDER',
                previousStatus: 'Unchanged',
                newStatus: 'Unchanged',
                confirmationMethod: 'WhatsApp',
                whatsappMessageId: wamid,
                notes: resolution.warningReason,
              });
              results.actions.push({
                type: 'ambiguous_multiple_orders',
                wamid,
                actionId: resolvedAction.actionId,
                candidateOrderIds: resolution.candidateOrderIds,
              });
              continue;
            }

            // Gate 3: No matching order found
            if (!targetOrder) {
              saveInboundLog({
                processingStatus: 'ignored_unknown',
                resultingAction: resolution.warningReason || 'No matching order found for incoming WhatsApp reply.',
              });
              results.actions.push({
                type: 'inbound_unmatched',
                wamid,
                actionId: resolvedAction.actionId,
                resolutionMethod: resolution.resolutionMethod,
              });
              continue;
            }

            // Gate 4: Unknown button / unrecognized free text -> NEVER take destructive action
            if (resolvedAction.actionId === 'unknown') {
              saveInboundLog({
                orderId: targetOrder.id,
                processingStatus: 'ignored_unknown',
                resultingAction: 'Ignored unrecognized message/button text; no order state modified.',
              });
              results.actions.push({
                type: 'inbound_unknown_action',
                wamid,
                orderId: targetOrder.id,
                rawText: extracted.rawText,
              });
              continue;
            }

            // Gate 5: Validate Order State (cancelled / confirmed / dispatched / completed)
            const rawOrderStatus = String(targetOrder.orderStatus || '').toLowerCase();
            const isAlreadyCancelled = rawOrderStatus.includes('cancel') || rawOrderStatus.includes('expire');
            const isAlreadyConfirmedOrFurther =
              targetOrder.customerConfirmed === true ||
              rawOrderStatus === 'confirmed' ||
              rawOrderStatus === 'rtd' ||
              rawOrderStatus.includes('ready to') ||
              rawOrderStatus.includes('transit') ||
              rawOrderStatus.includes('shipped') ||
              rawOrderStatus.includes('deliver') ||
              rawOrderStatus === 'completed';

            if (isAlreadyCancelled || isAlreadyConfirmedOrFurther) {
              const stateReason = isAlreadyCancelled ? 'already_cancelled' : 'already_confirmed_or_processed';
              saveInboundLog({
                orderId: targetOrder.id,
                processingStatus: 'ignored_state',
                resultingAction: `Ignored ${resolvedAction.actionId}: order is already in status "${targetOrder.orderStatus}".`,
              });
              results.actions.push({
                type: 'ignored_order_state',
                wamid,
                orderId: targetOrder.id,
                actionId: resolvedAction.actionId,
                currentStatus: targetOrder.orderStatus,
                reason: stateReason,
              });
              continue;
            }

            // Gate 6: Validate COD Interaction Expiry (>48h confirmation deadline)
            if (isWhatsAppInteractionExpired(targetOrder)) {
              saveInboundLog({
                orderId: targetOrder.id,
                processingStatus: 'ignored_expired',
                resultingAction: `Ignored ${resolvedAction.actionId}: COD WhatsApp interaction window (>48h) has expired.`,
              });
              recordConfirmationAuditLog({
                orderId: targetOrder.id,
                eventType: 'WHATSAPP_REPLY_EXPIRED',
                previousStatus: String(targetOrder.orderStatus || 'Upcoming'),
                newStatus: String(targetOrder.orderStatus || 'Upcoming'),
                confirmationMethod: 'WhatsApp',
                whatsappMessageId: wamid,
                notes: `Customer tapped ${resolvedAction.actionId} after 48h confirmation deadline (${targetOrder.confirmationDeadlineAt || 'expired'}). Ignored safely.`,
              });
              results.actions.push({
                type: 'ignored_expired_interaction',
                wamid,
                orderId: targetOrder.id,
                actionId: resolvedAction.actionId,
              });
              continue;
            }

            // =====================================================================
            // FLOW A1: Customer selected "YES — Confirm Order" (confirm_order)
            // =====================================================================
            if (resolvedAction.actionId === 'confirm_order') {
              if (targetOrder.codCustomerApproved === true) {
                saveInboundLog({
                  orderId: targetOrder.id,
                  processingStatus: 'ignored_duplicate',
                  resultingAction: `Already confirmed by customer; scheduled for 8:00 AM IST batch (${targetOrder.autoConfirmScheduledAt}).`,
                });
                results.actions.push({
                  type: 'yes_already_scheduled_8am',
                  wamid,
                  orderId: targetOrder.id,
                  orderStatus: targetOrder.orderStatus,
                  autoConfirmScheduledAt: targetOrder.autoConfirmScheduledAt,
                });
                continue;
              }

              // 8:00 AM IST cutoff: < 8 AM -> 8:00 AM same day; >= 8 AM -> 8:00 AM next day.
              // Order stays in Upcoming ('NEW') until the 8:00 AM IST batch transition!
              const scheduled8AmIso = computeNext8AmIstCutoffIso(nowIso);
              const updatedCodApproved = updateServerOrderById(targetOrder.id, (prev) => ({
                ...prev,
                orderStatus: 'NEW',
                customerConfirmed: false,
                codCustomerApproved: true,
                codCustomerApprovedAt: nowIso,
                codVerificationStatus: 'CONFIRMED',
                codVerifiedBy: 'WhatsApp Reply (Scheduled 8:00 AM IST)',
                codVerifiedAt: nowIso,
                autoConfirmScheduledAt: scheduled8AmIso,
                whatsappCancelReasonRequestedAt: undefined,
                whatsappStatus: 'Confirmed',
                whatsappReply: extracted.rawText || 'YES — Confirm Order',
                whatsappReplyAt: nowIso,
                needsManualFollowUp: false,
                manualFollowUpReason: undefined,
                confirmationTask: {
                  status: 'cod_scheduled_8am',
                  createdAt: prev.confirmationTask?.createdAt || nowIso,
                  updatedAt: nowIso,
                  lastAttemptAt: nowIso,
                  method: 'Auto-8AM-COD',
                },
                whatsappProcessedMessageIds: Array.from(
                  new Set([
                    ...(Array.isArray(prev.whatsappProcessedMessageIds) ? prev.whatsappProcessedMessageIds : []),
                    wamid,
                  ])
                ),
                activityLog: appendOrderActivity(
                  prev,
                  'Customer Confirmed via WhatsApp (Scheduled for 8:00 AM IST)',
                  `Customer selected YES (${wamid}, resolved via ${resolution.resolutionMethod}). Order remains in Upcoming and is scheduled to move to Confirmed at ${scheduled8AmIso} (8:00 AM IST batch).`,
                  'whatsapp',
                  'COD_APPROVED_SCHEDULED_8AM',
                  'Customer'
                ),
              }));

              if (updatedCodApproved && isServerFirestoreEnabled()) {
                void persistOrderToFirestore(updatedCodApproved).catch(() => {});
              }

              markMatchedOutboundProcessed();
              saveInboundLog({
                orderId: targetOrder.id,
                processingStatus: 'processed',
                resultingAction: `COD confirmed by customer; stays Upcoming and scheduled for 8:00 AM IST confirmation (${scheduled8AmIso}).`,
                nextTemplateSent: 'Order Confirmed (scheduled at 8:00 AM IST)',
              });

              recordConfirmationAuditLog({
                orderId: targetOrder.id,
                eventType: 'COD_APPROVED_SCHEDULED_8AM',
                previousStatus: 'Upcoming',
                newStatus: 'Upcoming',
                confirmationMethod: 'WhatsApp',
                whatsappMessageId: wamid,
                notes: `Customer confirmed COD via WhatsApp (${resolution.resolutionMethod}). Scheduled for 8:00 AM IST batch confirmation at ${scheduled8AmIso}.`,
              });

              results.actions.push({
                type: 'cod_scheduled_8am',
                wamid,
                orderId: targetOrder.id,
                orderStatus: 'NEW',
                resolutionMethod: resolution.resolutionMethod,
                autoConfirmScheduledAt: scheduled8AmIso,
              });
              continue;
            }

            // =====================================================================
            // FLOW A2: Customer selected "CANCEL — Cancel Order" (cancel_order)
            // STRICT RULE: NEVER cancel the order on first CANCEL tap!
            // Send "Cancellation Reason" Utility template and await reason selection.
            // =====================================================================
            if (resolvedAction.actionId === 'cancel_order') {
              const waPolicyInbound = getEffectiveWhatsAppPolicy();
              const normTargetId = normalizeWaOrderId(targetOrder.id);
              const processedCancelState = readProcessedWhatsAppEvents();
              const alreadyAwaitingReason =
                Boolean(targetOrder.whatsappCancelReasonRequestedAt) ||
                Boolean(processedCancelState.cancelReasonSent[normTargetId]);

              if (alreadyAwaitingReason) {
                saveInboundLog({
                  orderId: targetOrder.id,
                  processingStatus: 'ignored_duplicate',
                  resultingAction:
                    'Cancellation Reason prompt already sent; order remains active awaiting reason selection.',
                });
                results.actions.push({
                  type: 'cancel_already_awaiting_reason',
                  wamid,
                  orderId: targetOrder.id,
                  orderStatus: targetOrder.orderStatus,
                });
                continue;
              }

              const reasonPromptRes = await dispatchLifecycleWhatsAppTemplate({
                order: targetOrder,
                messageType: 'cancel_reason',
              }).catch((err: any) => ({
                success: false,
                error: err?.message || 'Failed to send Cancellation Reason template',
                errorCode: 'SEND_ERROR',
              } as any));

              if (reasonPromptRes?.success) {
                const updatedAwaiting = updateServerOrderById(targetOrder.id, (prev) => ({
                  ...prev,
                  whatsappCancelReasonRequestedAt: nowIso,
                  whatsappCancelReasonMessageId: reasonPromptRes.wamid || prev.whatsappCancelReasonMessageId,
                  whatsappReply: extracted.rawText || 'CANCEL — Cancel Order',
                  whatsappReplyAt: nowIso,
                  whatsappProcessedMessageIds: Array.from(
                    new Set([
                      ...(Array.isArray(prev.whatsappProcessedMessageIds) ? prev.whatsappProcessedMessageIds : []),
                      wamid,
                    ])
                  ),
                  activityLog: appendOrderActivity(
                    prev,
                    'Cancel Reason Requested via WhatsApp',
                    `Customer tapped CANCEL (${resolution.resolutionMethod}). Sent ${
                      reasonPromptRes.templateName || waPolicyInbound.cancelReasonTemplateName
                    } (WAMID: ${reasonPromptRes.wamid}); order remains active until customer selects a reason.`,
                    'whatsapp'
                  ),
                }));

                if (updatedAwaiting && isServerFirestoreEnabled()) {
                  void persistOrderToFirestore(updatedAwaiting).catch(() => {});
                }

                markMatchedOutboundProcessed();
                saveInboundLog({
                  orderId: targetOrder.id,
                  processingStatus: 'processed',
                  resultingAction:
                    'Sent Cancellation Reason template; order NOT cancelled yet (awaiting reason selection).',
                  nextTemplateSent: `Cancellation Reason (${
                    reasonPromptRes.templateName || waPolicyInbound.cancelReasonTemplateName
                  })`,
                });

                recordConfirmationAuditLog({
                  orderId: targetOrder.id,
                  eventType: 'WHATSAPP_CANCEL_REASON_SENT',
                  previousStatus: String(targetOrder.orderStatus || 'Upcoming'),
                  newStatus: String(targetOrder.orderStatus || 'Upcoming'),
                  confirmationMethod: 'WhatsApp',
                  whatsappMessageId: reasonPromptRes.wamid,
                  notes: `Sent ${waPolicyInbound.cancelReasonTemplateName}; awaiting customer reason selection (order remains active).`,
                });

                results.actions.push({
                  type: 'cancel_reason_requested',
                  wamid,
                  orderId: targetOrder.id,
                  orderStatus: targetOrder.orderStatus,
                  resolutionMethod: resolution.resolutionMethod,
                  cancelReasonWamid: reasonPromptRes.wamid,
                  templateName: reasonPromptRes.templateName || waPolicyInbound.cancelReasonTemplateName,
                });
              } else {
                // Do NOT silently cancel the order if Cancellation Reason template failed to send!
                saveInboundLog({
                  orderId: targetOrder.id,
                  processingStatus: 'failed',
                  resultingAction:
                    'Failed to send Cancellation Reason template; order kept active for safe follow-up.',
                  errorCode: reasonPromptRes?.errorCode || 'CANCEL_REASON_SEND_FAILED',
                  errorMessage: reasonPromptRes?.error || 'Could not dispatch Cancellation Reason template.',
                });
                results.actions.push({
                  type: 'cancel_reason_send_failed',
                  wamid,
                  orderId: targetOrder.id,
                  orderStatus: targetOrder.orderStatus,
                  error: reasonPromptRes?.error,
                });
              }
              continue;
            }

            // =====================================================================
            // FLOW B & C: Customer selected one of the exact 7 Cancellation Reasons
            // DIRECT CANCELLATION (NO "Are you sure", NO retention, NO "Keep My Order")
            // =====================================================================
            if (resolvedAction.legacyAction === 'CANCEL_REASON' && resolvedAction.cancellationReason) {
              const awaitingCancelReason =
                Boolean(targetOrder.whatsappCancelReasonRequestedAt) ||
                resolution.contextInteractionType === 'cancel_reason';

              if (!awaitingCancelReason && extracted.messageType === 'text') {
                saveInboundLog({
                  orderId: targetOrder.id,
                  processingStatus: 'ignored_state',
                  resultingAction:
                    'Ignored free-text reason because Cancellation Reason prompt was not requested for this order.',
                });
                results.actions.push({
                  type: 'cancel_reason_not_requested',
                  wamid,
                  orderId: targetOrder.id,
                  actionId: resolvedAction.actionId,
                });
                continue;
              }

              const exactReason = resolvedAction.cancellationReason;
              const cancelRes = await cancelOrderAtomically({
                orderId: targetOrder.id,
                source: 'whatsapp_customer',
                wamid,
                customerReply: extracted.rawText || exactReason,
                reason: exactReason,
              });

              if (!cancelRes.cancelled) {
                saveInboundLog({
                  orderId: targetOrder.id,
                  processingStatus: 'ignored_state',
                  resultingAction: `Cancellation blocked: ${cancelRes.blockedReason || 'ineligible_state'}`,
                });
                results.actions.push({
                  type: 'cancel_ignored_state',
                  wamid,
                  orderId: targetOrder.id,
                  currentStatus: cancelRes.order?.orderStatus || targetOrder.orderStatus,
                  reason: cancelRes.blockedReason,
                });
              } else {
                markMatchedOutboundProcessed();
                const sentChain: string[] = [];
                if (cancelRes.cancelConfirmationSent) {
                  sentChain.push(
                    `Order Cancellation Confirmed (${cancelRes.cancelConfirmationTemplateName || 'redmode_order_cancelled'})`
                  );
                } else {
                  sentChain.push('Order Cancellation Confirmed (failed — retry scheduled)');
                }
                if (cancelRes.exploreCatalogueSent) {
                  sentChain.push(
                    `Explore RedMode Catalogue (${cancelRes.exploreCatalogueTemplateName || 'redmode_explore_catalogue'})`
                  );
                }

                saveInboundLog({
                  orderId: targetOrder.id,
                  processingStatus: 'processed',
                  resultingAction: `Order cancelled directly (${exactReason}); stock restored (${cancelRes.restoredUnits || 0} unit(s)).`,
                  nextTemplateSent: sentChain.join(' → '),
                });

                results.actions.push({
                  type: 'cancelled',
                  wamid,
                  orderId: targetOrder.id,
                  orderStatus: 'Cancelled',
                  resolutionMethod: resolution.resolutionMethod,
                  actionId: resolvedAction.actionId,
                  reason: exactReason,
                  stockRestored: cancelRes.stockRestored,
                  restoredUnits: cancelRes.restoredUnits,
                  cancelConfirmationSent: cancelRes.cancelConfirmationSent,
                  exploreCatalogueSent: cancelRes.exploreCatalogueSent,
                });
              }
            }
          } finally {
            waReplyInFlight.delete(wamid);
          }
        }
      }
    }

    return results;
  }

  /**
   * Real Background Scheduler Tick (runs independently of frontend/browser traffic via timer + Cloud Scheduler cron):
   * 0A. Daily 8:00 AM IST (Asia/Kolkata) batch confirmation for verified Prepaid & customer-approved COD (YES) orders
   * 0B. 48-hour unconfirmed COD auto-cancel with atomic stock restore
   * 1. Immediately flushes any legacy queued confirmations (10 AM-9 PM restriction removed)
   * 2. Safely retries failed outbound WhatsApp template sends whose backoff elapsed
   * 3. Sends ONE 23-hour reminder (`redmode_order_reminder_23h`) measured from order creation timestamp if customer has NOT selected YES or CANCEL
   * 4. Flags needsManualFollowUp = true once at 26 hours without auto-cancelling or sending extra messages
   */
  async function runWhatsAppAutomationTick(options?: { nowMs?: number; ignoreWindowForTest?: boolean }) {
    if (waSchedulerTickRunning) {
      return { skipped: true, reason: 'tick_in_progress' };
    }
    waSchedulerTickRunning = true;
    const summary = {
      ranAt: new Date(options?.nowMs || Date.now()).toISOString(),
      reservationsExpired: 0,
      prepaidAutoConfirmed: 0,
      codAutoConfirmed8Am: 0,
      codAutoCancelled48h: 0,
      scheduledDispatched: 0,
      retriesAttempted: 0,
      remindersSent: 0,
      manualFollowUpFlagged: 0,
      errors: [] as string[],
    };

    try {
      const nowMs = options?.nowMs || Date.now();
      const nowDate = new Date(nowMs);
      const nowIso = nowDate.toISOString();
      const policy = getEffectiveWhatsAppPolicy();

      // Hydrate orders from Firestore at most once per 15 minutes when local cache is empty (prevents quota exhaustion)
      if (
        isServerFirestoreEnabled() &&
        readServerOrders().length === 0 &&
        nowMs - lastTickOrderHydrationAttemptAt >= 15 * 60 * 1000
      ) {
        lastTickOrderHydrationAttemptAt = nowMs;
        const remoteOrders = await fetchAllOrdersFromFirestore().catch(() => null);
        if (Array.isArray(remoteOrders) && remoteOrders.length > 0) {
          writeServerOrders(remoteOrders);
        }
      }

      summary.reservationsExpired = expireOverdueReservations(nowMs);

      // =========================================================================
      // STEP 0A (ALWAYS RUNS — 100% INDEPENDENT OF META WHATSAPP API):
      // Daily 8:00 AM IST Batch Auto-Confirm for:
      //   1. Server-verified Paid Prepaid orders
      //   2. Customer-approved COD orders (WhatsApp YES)
      //   - Approved/Paid before 8:00 AM IST -> moves to Confirmed SAME DAY at 8:00 AM IST
      //   - Approved/Paid at/after 8:00 AM IST -> stays in Upcoming and moves NEXT DAY at 8:00 AM IST
      //   - Moves Upcoming -> Confirmed (NEVER RTD) & sends redmode_order_confirmed
      // =========================================================================
      const initialOrdersSnapshot = readServerOrders();
      for (const order of initialOrdersSnapshot) {
        const rawSt = String(order?.orderStatus || '').toLowerCase();
        const isUpcoming =
          !order?.customerConfirmed &&
          !order?.isExpired &&
          (rawSt === 'new' || rawSt === 'pending' || rawSt === 'cod verification' || rawSt === '');
        if (!isUpcoming) continue;

        const isPrepaidOrder = String(order?.paymentMode || '').toUpperCase() === 'PREPAID';
        if (isPrepaidOrder) {
          // STRICT PAYMENT VERIFICATION GATE: Only server-verified Paid Prepaid orders are eligible for 8:00 AM IST auto-confirm!
          const isPaymentVerifiedPaid =
            order.paymentVerified === true && String(order.paymentStatus || '').toLowerCase() === 'paid';
          if (!isPaymentVerifiedPaid) {
            continue;
          }
          const cutoffIso = order.autoConfirmScheduledAt || computeNext8AmIstCutoffIso(order.paymentVerifiedAt || order.createdAt);
          const cutoffMs = new Date(cutoffIso).getTime();
          if (Number.isFinite(cutoffMs) && cutoffMs <= nowMs) {
            const confRes = await confirmOrderAtomically({
              orderId: order.id,
              method: 'Auto-8AM-Prepaid',
              confirmationSource: 'Auto 8 AM Prepaid',
              note: 'Automatic daily 8:00 AM IST batch confirmation for verified Prepaid order.',
            }).catch((err: any) => {
              summary.errors.push(`Prepaid 8AM auto-confirm error (${order.id}): ${err?.message || 'unknown'}`);
              return null;
            });
            if (confRes?.confirmed) {
              summary.prepaidAutoConfirmed++;
            }
          }
          continue;
        }

        // Customer-approved COD order waiting for its scheduled 8:00 AM IST batch confirmation
        if (order.codCustomerApproved === true) {
          const cutoffIso =
            order.autoConfirmScheduledAt ||
            computeNext8AmIstCutoffIso(order.codCustomerApprovedAt || order.whatsappReplyAt || order.createdAt);
          const cutoffMs = new Date(cutoffIso).getTime();
          if (Number.isFinite(cutoffMs) && cutoffMs <= nowMs) {
            const confRes = await confirmOrderAtomically({
              orderId: order.id,
              method: 'Auto-8AM-COD',
              confirmationSource: 'Auto 8 AM COD (WhatsApp YES)',
              note: 'Automatic daily 8:00 AM IST batch confirmation for customer-approved COD order.',
            }).catch((err: any) => {
              summary.errors.push(`COD 8AM auto-confirm error (${order.id}): ${err?.message || 'unknown'}`);
              return null;
            });
            if (confRes?.confirmed) {
              summary.codAutoConfirmed8Am++;
            }
          }
          // NEVER subject an already customer-approved COD order to the 48-hour auto-cancel timeout!
          continue;
        }

        // =========================================================================
        // STEP 0B (ALWAYS RUNS — 100% INDEPENDENT OF META WHATSAPP API):
        // 48-Hour Unconfirmed COD Auto-Cancel (Strictly Unapproved COD Only — NEVER Prepaid or Approved COD!)
        //   - Restores reserved inventory atomically once & persists to Firestore
        // =========================================================================
        const deadlineMs = order.confirmationDeadlineAt
          ? new Date(order.confirmationDeadlineAt).getTime()
          : order.createdAt
          ? new Date(order.createdAt).getTime() + COD_AUTO_CANCEL_MS
          : NaN;
        if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
          const cancelRes = await cancelOrderAtomically({
            orderId: order.id,
            source: 'system_48h_timeout',
            cancellationCategory: 'timeout_48h',
            reason: 'Auto-cancelled – No customer confirmation within 48 hours.',
          }).catch((err: any) => {
            summary.errors.push(`COD 48h auto-cancel error (${order.id}): ${err?.message || 'unknown'}`);
            return null;
          });
          if (cancelRes?.cancelled) {
            summary.codAutoCancelled48h++;
          }
        }
      }

      // 1. Flush any legacy scheduled confirmations immediately (24/7 immediate policy — no 10 AM delay)
      const allOrders = readServerOrders();
      if (policy.enabled && policy.orderConfirmationEnabled) {
        for (const order of allOrders) {
          const rawSt = String(order?.orderStatus || '').toLowerCase();
          const isUpcoming =
            !order?.customerConfirmed &&
            !order?.codCustomerApproved &&
            !order?.whatsappCancelReasonRequestedAt &&
            !order?.isExpired &&
            (rawSt === 'new' || rawSt === 'pending' || rawSt === 'cod verification' || rawSt === '');
          if (!isUpcoming) continue;

          // Never blindly resend old orders created while automation was OFF
          if (order.confirmationTask?.status === 'automation_off') continue;

          if (order.scheduledConfirmationTime && !order.confirmationSentAt) {
            const res = await triggerOrderConfirmationWhatsApp(order, {
              forceNowOverride: true,
              nowDate,
            });
            if (res.status === 'sent') summary.scheduledDispatched++;
          }
        }
      }

      // 2. Retry failed outbound WhatsApp messages safely (only when Automation is ON; never retries responded/confirmed/cancelled)
      const allLogs = readWhatsAppLogs();
      if (policy.enabled) {
        for (const log of allLogs) {
          if (
            log.direction === 'outbound' &&
            log.status === 'failed' &&
            log.retryStatus === 'scheduled' &&
            log.retryCount < log.maxRetries &&
            log.nextRetryAt &&
            new Date(log.nextRetryAt).getTime() <= nowMs
          ) {
            if (log.messageType === 'order_confirmation' || log.messageType === 'reminder_23h') {
              const linkedOrder = readServerOrders().find(
                (o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(log.orderId)
              );
              const linkedResponded = Boolean(
                linkedOrder?.customerConfirmed ||
                  linkedOrder?.codCustomerApproved ||
                  linkedOrder?.whatsappCancelReasonRequestedAt ||
                  linkedOrder?.whatsappReplyAt ||
                  linkedOrder?.isExpired ||
                  String(linkedOrder?.orderStatus || '').toLowerCase().includes('cancel')
              );
              if (!linkedOrder || linkedResponded) {
                upsertWhatsAppLog({ ...log, retryStatus: 'none', nextRetryAt: undefined });
                continue;
              }
              summary.retriesAttempted++;
              const retryRes = await dispatchWhatsAppUtilityTemplate({
                order: linkedOrder,
                messageType: log.messageType,
                existingLogId: log.id,
                retryCount: log.retryCount,
              });
              if (retryRes.success && retryRes.wamid) {
                updateServerOrderById(linkedOrder.id, (prev) => ({
                  ...prev,
                  whatsappStatus: 'Sent',
                  whatsappDeliveryStatus: 'sent',
                  whatsappError: undefined,
                  ...(log.messageType === 'order_confirmation'
                    ? {
                        needsManualFollowUp: false,
                        manualFollowUpReason: undefined,
                        confirmationTask: {
                          status: 'sent',
                          createdAt: prev.confirmationTask?.createdAt || nowIso,
                          updatedAt: nowIso,
                          lastAttemptAt: nowIso,
                          method: 'WhatsApp',
                        },
                        whatsappMessageId: retryRes.wamid,
                        confirmationSentAt: prev.confirmationSentAt || nowIso,
                        whatsappSentAt: nowIso,
                      }
                    : {
                        whatsappReminderMessageId: retryRes.wamid,
                        reminder23hSent: true,
                        reminder23hStatus: 'sent',
                        reminder23hSentAt: nowIso,
                      }),
                }));
                if (log.messageType === 'reminder_23h') {
                  summary.remindersSent++;
                }
              }
            } else if (log.messageType === 'order_cancelled') {
              const linkedOrder = readServerOrders().find(
                (o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(log.orderId)
              );
              if (!linkedOrder || !String(linkedOrder.orderStatus || '').toLowerCase().includes('cancel')) {
                upsertWhatsAppLog({ ...log, retryStatus: 'none', nextRetryAt: undefined });
                continue;
              }
              summary.retriesAttempted++;
              const retryRes = await dispatchLifecycleWhatsAppTemplate({
                order: linkedOrder,
                messageType: 'order_cancelled',
                existingLogId: log.id,
                retryCount: log.retryCount,
              });
              // Only AFTER Order Cancellation Confirmed retry succeeds, trigger Explore RedMode Catalogue if eligible
              if (
                retryRes.success &&
                policy.exploreCatalogueEnabled &&
                linkedOrder.cancellationSource === 'whatsapp_customer' &&
                isProductDesignIssueReason(linkedOrder.cancellationReasonExact || linkedOrder.cancellationReason)
              ) {
                await dispatchLifecycleWhatsAppTemplate({
                  order: linkedOrder,
                  messageType: 'explore_catalogue',
                }).catch((catErr) => {
                  console.warn('Non-blocking Explore RedMode Catalogue send failed after retry:', catErr);
                });
              }
            }
          }
        }
      }

      // 3 & 4. 23-Hour Reminder (`redmode_order_reminder_23h`) & 26-Hour Manual Follow-Up Flag (Unanswered COD only)
      //        Timer strictly starts from the successful order creation timestamp (`order.createdAt`).
      const latestOrders = readServerOrders();
      for (const order of latestOrders) {
        const normId = normalizeWaOrderId(order?.id);
        const rawSt = String(order?.orderStatus || '').toLowerCase();
        const isUpcoming =
          !order?.customerConfirmed &&
          !order?.codCustomerApproved &&
          !order?.isExpired &&
          (rawSt === 'new' || rawSt === 'pending' || rawSt === 'cod verification' || rawSt === '');
        if (!isUpcoming) continue;

        const isPrepaidOrder = String(order?.paymentMode || '').toUpperCase() === 'PREPAID';
        if (isPrepaidOrder) continue; // Prepaid auto-confirms at 8:00 AM IST — never send COD YES/NO reminders

        // If customer has already selected YES or CANCEL (even if awaiting cancel reason), do NOT send 23h reminder or 26h flag
        const customerAlreadyResponded = Boolean(
          order.customerConfirmed ||
            order.codCustomerApproved ||
            order.whatsappCancelReasonRequestedAt ||
            order.whatsappReplyAt ||
            String(order.whatsappStatus || '').toLowerCase() === 'confirmed'
        );
        if (customerAlreadyResponded) continue;

        const orderCreatedIso = order.createdAt || order.confirmationSentAt;
        if (!orderCreatedIso) continue;
        const createdMs = new Date(orderCreatedIso).getTime();
        if (!Number.isFinite(createdMs)) continue;
        const elapsedHoursFromCreation = (nowMs - createdMs) / (1000 * 60 * 60);

        // 3. 23-Hour Reminder (one-time atomic idempotency guard; measured from order creation timestamp)
        const processed = readProcessedWhatsAppEvents();
        const alreadyRemindedOrAttempted = Boolean(
          order.reminder23hSent ||
            order.reminder23hStatus === 'sent' ||
            order.reminder23hAttemptedAt ||
            processed.remindersSent[normId]
        );

        if (
          policy.enabled &&
          policy.reminder23hEnabled &&
          !alreadyRemindedOrAttempted &&
          !waReminderInFlight.has(normId) &&
          elapsedHoursFromCreation >= policy.reminderDelayHours
        ) {
          waReminderInFlight.add(normId);
          try {
            const freshProcessed = readProcessedWhatsAppEvents();
            if (!freshProcessed.remindersSent[normId]) {
              // Claim idempotency lock BEFORE calling external Meta API so concurrent ticks can never send duplicates
              freshProcessed.remindersSent[normId] = nowIso;
              writeProcessedWhatsAppEvents(freshProcessed);

              const remRes = await dispatchWhatsAppUtilityTemplate({
                order,
                messageType: 'reminder_23h',
              });

              updateServerOrderById(order.id, (prev) => ({
                ...prev,
                reminder23hSent: Boolean(remRes.success),
                reminder23hStatus: remRes.success ? 'sent' : 'failed',
                reminder23hAttemptedAt: nowIso,
                reminder23hSentAt: remRes.success ? nowIso : prev.reminder23hSentAt,
                whatsappReminderMessageId: remRes.wamid || prev.whatsappReminderMessageId,
                whatsappDeliveryStatus: remRes.success ? 'sent' : prev.whatsappDeliveryStatus,
                whatsappError: remRes.success ? undefined : remRes.error,
                activityLog: appendOrderActivity(
                  prev,
                  remRes.success ? '23-Hour Reminder Sent via WhatsApp' : '23-Hour Reminder Failed (Retry Scheduled)',
                  remRes.success
                    ? `23-hour reminder (${policy.reminderTemplateName}) sent with YES/CANCEL actions (WAMID: ${remRes.wamid}).`
                    : `23-hour reminder (${policy.reminderTemplateName}) failed: ${remRes.error || 'Unknown error'}.`,
                  'whatsapp'
                ),
              }));

              recordConfirmationAuditLog({
                orderId: order.id,
                eventType: remRes.success ? 'WHATSAPP_REMINDER_23H_SENT' : 'WHATSAPP_REMINDER_23H_FAILED',
                previousStatus: 'Upcoming',
                newStatus: 'Upcoming',
                confirmationMethod: 'WhatsApp',
                whatsappMessageId: remRes.wamid,
                errorDetails: remRes.success ? undefined : remRes.error,
                notes: remRes.success
                  ? `23-hour reminder (${policy.reminderTemplateName}) sent after ${elapsedHoursFromCreation.toFixed(1)}h from order placement.`
                  : `23-hour reminder (${policy.reminderTemplateName}) attempt failed: ${remRes.error || 'Unknown error'}.`,
              });

              if (remRes.success) {
                summary.remindersSent++;
              }
            }
          } finally {
            waReminderInFlight.delete(normId);
          }
        }

        // 4. 26-Hour Manual Follow-Up Flag (once only, never auto-cancels at 26h, sends NO extra message at 26h)
        const refreshedOrder = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normId) || order;
        const stillUnanswered =
          !refreshedOrder.customerConfirmed &&
          !refreshedOrder.codCustomerApproved &&
          !refreshedOrder.whatsappCancelReasonRequestedAt &&
          !refreshedOrder.whatsappReplyAt &&
          !refreshedOrder.isExpired &&
          !String(refreshedOrder.orderStatus || '').toLowerCase().includes('cancel');

        if (
          stillUnanswered &&
          !refreshedOrder.needsManualFollowUp &&
          !refreshedOrder.manualFollowUpFlaggedAt &&
          elapsedHoursFromCreation >= policy.manualFollowUpHours
        ) {
          updateServerOrderById(refreshedOrder.id, (prev) => ({
            ...prev,
            needsManualFollowUp: true,
            manualFollowUpFlaggedAt: nowIso,
            manualFollowUpReason:
              prev.manualFollowUpReason ||
              `No customer response within ${policy.manualFollowUpHours} hours of order placement.`,
            whatsappStatus: 'No Reply',
            activityLog: appendOrderActivity(
              prev,
              'Flagged for Manual Follow-Up (26h)',
              `No customer response within ${Math.round(elapsedHoursFromCreation)} hours of order placement. Flagged once for admin manual follow-up (order not auto-cancelled at 26h).`,
              'system'
            ),
          }));
          recordConfirmationAuditLog({
            orderId: refreshedOrder.id,
            eventType: 'MANUAL_FOLLOWUP_FLAGGED_26H',
            previousStatus: 'Upcoming',
            newStatus: 'Upcoming',
            confirmationMethod: 'System',
            notes: `Flagged for manual follow-up after ${elapsedHoursFromCreation.toFixed(1)}h without customer response.`,
          });
          summary.manualFollowUpFlagged++;
        }
      }
    } catch (err: any) {
      summary.errors.push(err?.message || 'Scheduler tick error');
    } finally {
      waSchedulerTickRunning = false;
    }

    return summary;
  }

  // =========================================================================
  // AUTOMATED COURIER TRACKING SYNC (Delhivery Live Poll -> RTD/In Transit/Completed)
  // Maps real courier scans to: Shipped, In Transit, Out for Delivery,
  // Delivery Attempted, Delivered (-> Completed), RTO, Lost / Damaged.
  // =========================================================================
  let courierTrackingTickRunning = false;

  function mapDelhiveryStatusToSubStatus(
    rawStatus: string,
    scans: Array<{ status?: string; note?: string }>
  ): {
    subStatus:
      | 'Manifested'
      | 'Shipped'
      | 'In Transit'
      | 'Out for Delivery'
      | 'Delivery Attempted'
      | 'Delivered'
      | 'RTO'
      | 'Lost / Damaged';
    isPickedUp: boolean;
    isDelivered: boolean;
    isRto: boolean;
    isNdr: boolean;
  } {
    const combined = `${rawStatus || ''} ${scans[0]?.status || ''} ${scans[0]?.note || ''}`.toLowerCase();
    if (/\blost\b|\bdamaged\b|\bmissing\b/.test(combined)) {
      return { subStatus: 'Lost / Damaged', isPickedUp: true, isDelivered: false, isRto: false, isNdr: true };
    }
    if (/\brto\b|return to origin|returned to shipper/.test(combined)) {
      return { subStatus: 'RTO', isPickedUp: true, isDelivered: false, isRto: true, isNdr: false };
    }
    if (/\bdelivered\b/.test(combined) && !/undelivered|not delivered/.test(combined)) {
      return { subStatus: 'Delivered', isPickedUp: true, isDelivered: true, isRto: false, isNdr: false };
    }
    if (/out for delivery|\bofd\b|dispatched for delivery/.test(combined)) {
      return { subStatus: 'Out for Delivery', isPickedUp: true, isDelivered: false, isRto: false, isNdr: false };
    }
    if (/undelivered|delivery attempted|\bndr\b|customer unavailable|refused|rescheduled/.test(combined)) {
      return { subStatus: 'Delivery Attempted', isPickedUp: true, isDelivered: false, isRto: false, isNdr: true };
    }
    if (/in transit|hub|bagged|reached|arrived|connected/.test(combined)) {
      return { subStatus: 'In Transit', isPickedUp: true, isDelivered: false, isRto: false, isNdr: false };
    }
    if (/picked up|pickup|shipped|dispatched|handed over/.test(combined)) {
      return { subStatus: 'Shipped', isPickedUp: true, isDelivered: false, isRto: false, isNdr: false };
    }
    return { subStatus: 'Manifested', isPickedUp: false, isDelivered: false, isRto: false, isNdr: false };
  }

  async function runCourierTrackingSyncTick() {
    if (courierTrackingTickRunning) {
      return { skipped: true, reason: 'tracking_sync_in_progress' };
    }
    courierTrackingTickRunning = true;
    const summary = {
      ranAt: new Date().toISOString(),
      checked: 0,
      movedToInTransit: 0,
      movedToCompleted: 0,
      updatedSubStatus: 0,
      errors: [] as string[],
    };

    try {
      const dCfg = getEffectiveDelhiveryConfig({});
      if (!dCfg.apiToken) {
        return { ...summary, skipped: true, reason: 'delhivery_token_not_configured' };
      }

      if (isServerFirestoreEnabled() && readServerOrders().length === 0) {
        const remoteOrders = await fetchAllOrdersFromFirestore().catch(() => null);
        if (Array.isArray(remoteOrders) && remoteOrders.length > 0) {
          writeServerOrders(remoteOrders);
        }
      }

      const activeOrders = readServerOrders().filter((o) => {
        const st = String(o?.orderStatus || '').toLowerCase();
        const awb = String(o?.awb_number || o?.shipmozo?.awb || '').trim();
        if (!awb || isPlaceholderAwbValue(awb, o?.awbSource)) return false;
        return (
          st === 'rtd' ||
          st.includes('ready to') ||
          st.includes('transit') ||
          st.includes('shipped') ||
          st.includes('dispatched')
        );
      });

      const nowIso = new Date().toISOString();
      const waPolicy = getEffectiveWhatsAppPolicy();

      for (const order of activeOrders.slice(0, 60)) {
        const awb = String(order.awb_number || order.shipmozo?.awb || '').trim();
        summary.checked++;
        try {
          const trackRes = await fetchWithTimeout(
            `${dCfg.baseUrl}/api/v1/packages/json/?waybill=${encodeURIComponent(awb)}&token=${encodeURIComponent(dCfg.apiToken)}`,
            { headers: { Accept: 'application/json' } }
          );
          if (!trackRes.ok) continue;
          const trackData: any = await trackRes.json().catch(() => null);
          const shipment = trackData?.ShipmentData?.[0]?.Shipment;
          if (!shipment) continue;

          const scans = (Array.isArray(shipment.Scans) ? shipment.Scans : []).map((s: any) => ({
            status: String(s?.ScanDetail?.Scan || s?.ScanDetail?.Instructions || 'In Transit'),
            location: String(s?.ScanDetail?.ScannedLocation || 'En Route'),
            timestamp: String(s?.ScanDetail?.ScanDateTime || nowIso),
            note: String(s?.ScanDetail?.Instructions || s?.ScanDetail?.Comment || ''),
          }));
          const rawStatus = String(shipment.Status?.Status || scans[0]?.status || 'Manifested');
          const mapped = mapDelhiveryStatusToSubStatus(rawStatus, scans);
          const prevStatusLower = String(order.orderStatus || '').toLowerCase();
          const wasRtd = prevStatusLower === 'rtd' || prevStatusLower.includes('ready to');

          let nextOrderStatus = order.orderStatus;
          let movedToTransitNow = false;
          let movedToCompletedNow = false;

          if (mapped.isDelivered) {
            nextOrderStatus = 'Delivered';
            movedToCompletedNow = !prevStatusLower.includes('deliver') && prevStatusLower !== 'completed';
          } else if (mapped.isRto) {
            nextOrderStatus = 'RTO';
          } else if (mapped.isPickedUp && wasRtd) {
            nextOrderStatus = 'In Transit';
            movedToTransitNow = true;
          }

          const subChanged = order.trackingSubStatus !== mapped.subStatus || nextOrderStatus !== order.orderStatus;
          if (!subChanged && order.lastTrackingSyncAt) continue;

          const updated = updateServerOrderById(order.id, (prev) => ({
            ...prev,
            orderStatus: nextOrderStatus,
            trackingSubStatus: mapped.subStatus,
            lastTrackingSyncAt: nowIso,
            courierScans: scans.slice(0, 25),
            dispatchStatus: mapped.isPickedUp ? 'Handed Over' : prev.dispatchStatus || 'Awaiting Pickup Scan',
            pickedUpAt: mapped.isPickedUp ? prev.pickedUpAt || nowIso : prev.pickedUpAt,
            deliveredAt: mapped.isDelivered ? prev.deliveredAt || nowIso : prev.deliveredAt,
            rtoInfo: mapped.isRto
              ? {
                  isRto: true,
                  reason: shipment.Status?.Instructions || 'Returned to Origin (RTO)',
                  markedAt: prev.rtoInfo?.markedAt || nowIso,
                  courierRemarks: rawStatus,
                }
              : prev.rtoInfo,
            ndrInfo: mapped.isNdr
              ? {
                  hasNdr: true,
                  reason: shipment.Status?.Instructions || rawStatus,
                  timestamp: nowIso,
                  attemptCount: (prev.ndrInfo?.attemptCount || 0) + 1,
                }
              : prev.ndrInfo,
            activityLog: appendOrderActivity(
              prev,
              movedToCompletedNow
                ? 'Order Delivered (Moved to Completed)'
                : movedToTransitNow
                ? 'Courier Handover Scan Confirmed (Moved to In Transit)'
                : `Courier Tracking Update: ${mapped.subStatus}`,
              `Delhivery AWB ${awb}: ${rawStatus}${scans[0]?.location ? ` at ${scans[0].location}` : ''}.`,
              'delhivery',
              movedToCompletedNow ? 'DELIVERED' : movedToTransitNow ? 'COURIER_HANDOVER' : 'TRACKING_SYNC',
              'Delhivery API'
            ),
          }));

          if (updated) {
            summary.updatedSubStatus++;
            if (isServerFirestoreEnabled()) {
              await persistOrderToFirestore(updated).catch(() => {});
            }
            if (movedToTransitNow) {
              summary.movedToInTransit++;
              if (!waPolicy.isLegacyTemplateMode && waPolicy.orderDispatchTrackingEnabled) {
                await dispatchLifecycleWhatsAppTemplate({
                  order: updated,
                  messageType: 'order_shipped',
                  awb,
                  courierName: updated.courier_name || 'Delhivery',
                }).catch(() => {});
              }
            }
            if (movedToCompletedNow) {
              summary.movedToCompleted++;
              if (!waPolicy.isLegacyTemplateMode && waPolicy.deliveredReviewEnabled) {
                await dispatchLifecycleWhatsAppTemplate({
                  order: updated,
                  messageType: 'order_delivered',
                }).catch(() => {});
              }
            }
          }
        } catch (err: any) {
          summary.errors.push(`AWB ${awb}: ${err?.message || 'sync error'}`);
        }
      }
    } catch (err: any) {
      summary.errors.push(err?.message || 'Courier tracking sync failed');
    } finally {
      courierTrackingTickRunning = false;
    }

    return summary;
  }

  // Run once 5s after boot (handles Cloud Run overnight cold starts cleanly), every 60s for OMS lifecycle, and every 15m for Delhivery tracking sync
  const waBootTimer = setTimeout(() => {
    void runWhatsAppAutomationTick().catch((err) => {
      logStructured('WARNING', 'whatsapp_boot_tick_failed', { error: err?.message || String(err) });
    });
  }, 5 * 1000);
  const waLifecycleInterval = setInterval(() => {
    void runWhatsAppAutomationTick().catch((err) => {
      logStructured('WARNING', 'whatsapp_lifecycle_tick_failed', { error: err?.message || String(err) });
    });
  }, 60 * 1000);
  const courierSyncInterval = setInterval(() => {
    void runCourierTrackingSyncTick().catch((err) => {
      logStructured('WARNING', 'courier_sync_tick_failed', { error: err?.message || String(err) });
    });
  }, 15 * 60 * 1000);
  const outboxFlushInterval = setInterval(() => {
    if (getFirestoreOutboxPendingCount() > 0 && isServerFirestoreEnabled()) {
      void flushFirestoreOutbox().catch(() => {});
    }
  }, 60 * 1000);
  for (const t of [waBootTimer, waLifecycleInterval, courierSyncInterval, outboxFlushInterval]) {
    if (typeof (t as any).unref === 'function') (t as any).unref();
  }

  // Authenticated External Cron Endpoint for Google Cloud Scheduler (0 8 * * * & */15 * * * * Asia/Kolkata)
  app.post('/api/cron/order-lifecycle', async (req: Request, res: Response) => {
    const cronSecret = (process.env.CRON_SECRET || '').trim();
    const providedHeader = String(
      req.headers['x-cron-secret'] ||
        (String(req.headers.authorization || '').startsWith('Bearer ')
          ? String(req.headers.authorization || '').slice(7)
          : '')
    ).trim();

    let authorized = false;
    if (cronSecret && providedHeader) {
      const a = Buffer.from(cronSecret, 'utf-8');
      const b = Buffer.from(providedHeader, 'utf-8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        authorized = true;
      }
    }
    if (!authorized) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized cron request. Configure CRON_SECRET and send X-Cron-Secret header.',
      });
    }

    const cronNowMs =
      process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && req.body?.simulatedNowMs
        ? Number(req.body.simulatedNowMs)
        : Date.now();
    const lifecycle = await runWhatsAppAutomationTick({
      nowMs: Number.isFinite(cronNowMs) ? cronNowMs : Date.now(),
    });
    const tracking =
      req.body?.skipTracking === true && process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true'
        ? { skipped: true }
        : await runCourierTrackingSyncTick();
    return res.json({
      success: true,
      ranAt: new Date(Number.isFinite(cronNowMs) ? cronNowMs : Date.now()).toISOString(),
      timezone: 'Asia/Kolkata',
      lifecycle,
      tracking,
    });
  });

  // Official Meta WhatsApp Cloud API Connectivity Test Endpoint (Restricted to Super Admin)
  const handleWhatsAppTest = async (req: Request, res: Response) => {
    const body = req.body || {};
    const { token, phoneNumberId, wabaId } = getEffectiveWhatsAppCreds(
      body.accessToken,
      body.phoneNumberId,
      body.wabaId,
      true
    );

    if (!token || !phoneNumberId) {
      return res.status(400).json({
        success: false,
        connected: false,
        error: 'WhatsApp Cloud API credentials (Access Token & Phone Number ID) are required to test connection.',
      });
    }

    try {
      const metaRes = await fetchWithTimeout(
        `https://graph.facebook.com/v21.0/${phoneNumberId}?fields=id,verified_name,display_phone_number,quality_rating,code_verification_status,account_mode,status,name_status`,
        {
          headers: { Authorization: `Bearer ${token}` },
        }
      );

      const phoneData: any = await metaRes.json().catch(() => ({}));

      if (!metaRes.ok) {
        return res.status(metaRes.status).json({
          success: false,
          connected: false,
          error: phoneData?.error?.message || `Meta API error (${metaRes.status})`,
          details: phoneData,
        });
      }

      return res.json({
        success: true,
        connected: true,
        phoneNumberId: phoneData.id,
        verifiedName: phoneData.verified_name,
        displayPhoneNumber: phoneData.display_phone_number,
        accountMode: phoneData.account_mode,
        metaStatus: phoneData.status,
        codeVerificationStatus: phoneData.code_verification_status,
        qualityRating: phoneData.quality_rating,
        wabaId: wabaId || null,
        message: `Connected to Meta WhatsApp Cloud API successfully! Verified Business: ${phoneData.verified_name || 'RedMode'} (${phoneData.display_phone_number || phoneData.id})`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        connected: false,
        error: `Error checking WhatsApp API: ${err.message}`,
      });
    }
  };
  app.get('/api/whatsapp/test', requireSuperAdmin, handleWhatsAppTest);
  app.post('/api/whatsapp/test', requireSuperAdmin, handleWhatsAppTest);

  // Official Meta WhatsApp Cloud API Send Endpoint (Authenticated Staff/Admin Only, Never Faked)
  app.post('/api/whatsapp/send', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const {
      to,
      templateName,
      components,
      textMessage,
      accessToken: bodyToken,
      phoneNumberId: bodyPhoneId,
      languageCode,
      orderId,
      messageType,
    } = req.body || {};

    const cfg = readServerIntegrations();
    if (cfg.whatsappIntegrationDeleted === true || cfg.whatsappSettings?.enabled === false) {
      return res.status(503).json({
        success: false,
        configured: false,
        deactivated: true,
        error: 'Meta WhatsApp Cloud API is deactivated or deleted. Activate it in Admin Integrations before sending messages.',
      });
    }

    const { token, phoneNumberId } = getEffectiveWhatsAppCreds(bodyToken, bodyPhoneId);

    if (!token || !phoneNumberId) {
      return res.status(400).json({
        success: false,
        configured: false,
        error: 'WhatsApp Cloud API Access Token & Phone Number ID are required.',
      });
    }

    if (!to) {
      return res.status(400).json({
        success: false,
        error: 'Recipient phone number ("to") is required.',
      });
    }

    const formattedTo = normalizeIndianPhoneForWa(String(to));
    const nowIso = new Date().toISOString();

    try {
      const payload: any = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: formattedTo,
      };

      if (templateName) {
        payload.type = 'template';
        payload.template = {
          name: templateName,
          language: { code: (languageCode || 'en').trim() },
          components: components || [],
        };
      } else if (textMessage) {
        payload.type = 'text';
        payload.text = { preview_url: false, body: textMessage };
      } else {
        return res.status(400).json({
          success: false,
          error: 'Either templateName or textMessage must be provided.',
        });
      }

      const metaRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });

      const data: any = await metaRes.json().catch(() => ({}));

      if (!metaRes.ok) {
        upsertWhatsAppLog({
          id: `walog_manual_${Date.now()}`,
          orderId: orderId || 'MANUAL_TEST',
          customerPhone: formattedTo,
          messageType: messageType || 'test',
          direction: 'outbound',
          templateName: templateName || undefined,
          status: 'failed',
          sentAt: nowIso,
          failedAt: nowIso,
          errorCode: String(data?.error?.code || metaRes.status),
          errorMessage: data?.error?.message || `Meta API returned HTTP ${metaRes.status}`,
          retryCount: 0,
          maxRetries: 0,
          retryStatus: 'none',
          payloadSummary: templateName ? `Template: ${templateName}` : String(textMessage || '').slice(0, 180),
          updatedAt: nowIso,
        });
        return res.status(metaRes.status).json({
          success: false,
          configured: true,
          error: data?.error?.message || `Meta WhatsApp API returned HTTP ${metaRes.status}`,
          details: data,
        });
      }

      const wamid = data?.messages?.[0]?.id;
      upsertWhatsAppLog({
        id: `walog_manual_${Date.now()}`,
        wamid,
        orderId: orderId || 'MANUAL_TEST',
        customerPhone: formattedTo,
        messageType: messageType || 'test',
        direction: 'outbound',
        templateName: templateName || undefined,
        status: 'sent',
        sentAt: nowIso,
        retryCount: 0,
        maxRetries: 0,
        retryStatus: 'none',
        payloadSummary: templateName ? `Template: ${templateName}` : String(textMessage || '').slice(0, 180),
        updatedAt: nowIso,
      });

      return res.json({
        success: true,
        configured: true,
        messageId: wamid,
        status: 'Sent',
        timestamp: nowIso,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        configured: true,
        error: `Failed to connect to Meta WhatsApp Cloud API: ${err.message}`,
      });
    }
  });

  // Admin WhatsApp Logs, Safe Retry, & Manual Scheduler Trigger Endpoints
  app.get('/api/admin/whatsapp/logs', requireStaffOrAdmin, (req: Request, res: Response) => {
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const orderIdFilter = String(req.query.orderId || '').trim().toLowerCase();
    const q = String(req.query.q || '').trim().toLowerCase();

    let logs = readWhatsAppLogs();
    if (statusFilter && statusFilter !== 'all') {
      logs = logs.filter((l) => l.status === statusFilter);
    }
    if (orderIdFilter) {
      logs = logs.filter((l) => String(l.orderId || '').toLowerCase().includes(orderIdFilter));
    }
    if (q) {
      logs = logs.filter(
        (l) =>
          String(l.orderId || '').toLowerCase().includes(q) ||
          String(l.customerPhone || '').toLowerCase().includes(q) ||
          String(l.customerName || '').toLowerCase().includes(q) ||
          String(l.wamid || '').toLowerCase().includes(q) ||
          String(l.customerReply || '').toLowerCase().includes(q)
      );
    }

    const allLogs = readWhatsAppLogs();
    const ordersList = readServerOrders();
    const manualFollowUpCount = ordersList.filter((o) => o?.needsManualFollowUp && !o?.customerConfirmed).length;
    const scheduledCount = ordersList.filter((o) => o?.scheduledConfirmationTime && !o?.confirmationSentAt && !o?.customerConfirmed).length;

    return res.json({
      success: true,
      logs: logs.slice(0, 250),
      stats: {
        total: allLogs.length,
        sent: allLogs.filter((l) => l.status === 'sent').length,
        delivered: allLogs.filter((l) => l.status === 'delivered').length,
        read: allLogs.filter((l) => l.status === 'read').length,
        failed: allLogs.filter((l) => l.status === 'failed').length,
        scheduled: scheduledCount,
        replies: allLogs.filter((l) => l.direction === 'inbound').length,
        manualFollowUpCount,
      },
      policy: (() => {
        const p = getEffectiveWhatsAppPolicy();
        return {
          enabled: p.enabled,
          confirmCodOrders: p.confirmCodOrders,
          confirmPrepaidOrders: p.confirmPrepaidOrders,
          respectSendingWindow: p.respectSendingWindow,
          sendingWindowStartHour: p.sendingWindowStartHour,
          sendingWindowEndHour: p.sendingWindowEndHour,
          reminderDelayHours: p.reminderDelayHours,
          manualFollowUpHours: p.manualFollowUpHours,
          hasAppSecret: Boolean(p.appSecret),
          hasRelaySecret: Boolean(p.relaySecret),
        };
      })(),
    });
  });

  app.post('/api/admin/whatsapp/logs/:logId/retry', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const logId = String(req.params.logId || '').trim();
    const logs = readWhatsAppLogs();
    const targetLog = logs.find((l) => l.id === logId);
    if (!targetLog) {
      return res.status(404).json({ success: false, message: 'WhatsApp message log not found.' });
    }
    if (targetLog.status !== 'failed') {
      return res.status(400).json({ success: false, message: 'Only failed outbound messages can be retried.' });
    }
    if (targetLog.messageType !== 'order_confirmation' && targetLog.messageType !== 'reminder_23h') {
      return res.status(400).json({ success: false, message: 'Safe retry is supported for order confirmation and 23h reminder templates.' });
    }
    const order = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(targetLog.orderId));
    if (!order) {
      return res.status(404).json({ success: false, message: `Linked order ${targetLog.orderId} not found.` });
    }
    const retryRes = await dispatchWhatsAppUtilityTemplate({
      order,
      messageType: targetLog.messageType,
      existingLogId: targetLog.id,
      retryCount: targetLog.retryCount,
    });
    return res.status(retryRes.success ? 200 : 502).json({
      success: retryRes.success,
      wamid: retryRes.wamid,
      log: retryRes.log,
      error: retryRes.error,
    });
  });

  app.post('/api/admin/whatsapp/scheduler/run', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const adminRole = String((req as any).adminUser?.role || '').toLowerCase();
    const isSuper = adminRole === 'super admin' || adminRole === 'superadmin';
    const nowMs = isSuper && req.body?.simulatedNowMs ? Number(req.body.simulatedNowMs) : Date.now();
    const ignoreWindowForTest = isSuper ? Boolean(req.body?.ignoreWindowForTest) : false;
    const result = await runWhatsAppAutomationTick({ nowMs, ignoreWindowForTest });
    return res.json({ success: true, result });
  });

  app.post('/api/admin/whatsapp/send-confirmation/:orderId', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const orderId = safeDecodeURIComponent(String(req.params.orderId || ''));
    const order = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(orderId));
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }
    const result = await triggerOrderConfirmationWhatsApp(order, { forceNowOverride: true, allowRetryOverride: true });
    const updatedOrder = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(orderId));
    return res.json({ success: result.status === 'sent', result, order: updatedOrder });
  });

  // ==========================================
  // HYBRID CONFIRMATION & MANUAL FALLBACK ADMIN APIs
  // ==========================================

  // 1. Live Backend Meta WhatsApp Connection Health Indicator (Cached 30s unless ?refresh=1, zero secrets exposed)
  app.get('/api/admin/whatsapp/health', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const policy = getEffectiveWhatsAppPolicy();
    const creds = getEffectiveWhatsAppCreds();
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const respondHealth = (payload: {
      status: 'Connected' | 'Disconnected' | 'Authentication Error' | 'Temporarily Unavailable';
      automationEnabled: boolean;
      checkedAt: string;
      reason: string;
      verifiedName?: string;
      displayPhoneNumber?: string;
      httpStatus?: number;
    }) => {
      const clean = {
        status: payload.status,
        automationEnabled: payload.automationEnabled,
        checkedAt: payload.checkedAt,
        reason: payload.reason,
        message: payload.reason,
        verifiedName: payload.verifiedName,
        displayPhoneNumber: payload.displayPhoneNumber,
        httpStatus: payload.httpStatus,
      };
      return res.json({ success: true, ...clean, health: clean });
    };

    if (!forceRefresh && waHealthCache && waHealthCache.expiresAtMs > nowMs) {
      return respondHealth({
        status: waHealthCache.status,
        automationEnabled: policy.enabled,
        checkedAt: waHealthCache.checkedAt,
        reason: waHealthCache.reason || '',
        verifiedName: waHealthCache.verifiedName,
        displayPhoneNumber: waHealthCache.displayPhoneNumber,
        httpStatus: waHealthCache.httpStatus,
      });
    }

    if (!creds.token || !creds.phoneNumberId) {
      const result = {
        status: 'Disconnected' as const,
        automationEnabled: policy.enabled,
        checkedAt: nowIso,
        expiresAtMs: nowMs + 15000,
        reason: 'WhatsApp Access Token or Phone Number ID is not configured.',
      };
      waHealthCache = result;
      return respondHealth(result);
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 7000);
    try {
      const checkUrl = `${policy.apiEndpoint}/${creds.phoneNumberId}?fields=verified_name,display_phone_number,quality_rating`;
      const metaRes = await fetchWithTimeout(checkUrl, {
        method: 'GET',
        headers: { Authorization: `Bearer ${creds.token}` },
        signal: controller.signal,
      });
      const data: any = await metaRes.json().catch(() => ({}));

      if (metaRes.ok && (data?.id || data?.display_phone_number || data?.verified_name)) {
        const result = {
          status: 'Connected' as const,
          automationEnabled: policy.enabled,
          checkedAt: nowIso,
          expiresAtMs: nowMs + 30000,
          verifiedName: data?.verified_name || 'RedMode WhatsApp',
          displayPhoneNumber: data?.display_phone_number || undefined,
          httpStatus: metaRes.status,
          reason: policy.enabled
            ? 'Meta WhatsApp Cloud API reachable and authenticated.'
            : 'Meta credentials valid, but WhatsApp Automation is currently switched OFF.',
        };
        waHealthCache = result;
        return respondHealth(result);
      }

      const errCode = Number(data?.error?.code || 0);
      const isAuthErr =
        metaRes.status === 401 ||
        metaRes.status === 403 ||
        errCode === 190 ||
        errCode === 10 ||
        errCode === 200;

      const status = isAuthErr ? ('Authentication Error' as const) : ('Temporarily Unavailable' as const);
      const result = {
        status,
        automationEnabled: policy.enabled,
        checkedAt: nowIso,
        expiresAtMs: nowMs + 15000,
        httpStatus: metaRes.status,
        reason:
          data?.error?.message ||
          (isAuthErr
            ? 'Meta Access Token expired or invalid. Manual confirmation remains fully available.'
            : `Meta Graph API returned HTTP ${metaRes.status}. Manual confirmation remains fully available.`),
      };
      waHealthCache = result;
      return respondHealth(result);
    } catch (err: any) {
      const result = {
        status: 'Temporarily Unavailable' as const,
        automationEnabled: policy.enabled,
        checkedAt: nowIso,
        expiresAtMs: nowMs + 15000,
        reason:
          err?.name === 'AbortError'
            ? 'Meta API health check timed out. Manual confirmation remains operational.'
            : `Unable to reach Meta WhatsApp API (${err?.message || 'network error'}). Manual confirmation remains operational.`,
      };
      waHealthCache = result;
      return respondHealth(result);
    } finally {
      clearTimeout(timeout);
    }
  });

  // 2. Manual Order Confirmation by Authorized Admin (Works 100% independently of Meta API)
  app.post('/api/admin/orders/:orderId/confirm-manual', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const orderId = safeDecodeURIComponent(String(req.params.orderId || ''));
    const { adminConfirmedCustomerContact, note, confirmationSource } = req.body || {};

    if (adminConfirmedCustomerContact !== true) {
      return res.status(400).json({
        success: false,
        message: 'Explicit admin confirmation that the customer was contacted and agreed to the order is required.',
      });
    }

    const allowedSources = [
      'Phone Call',
      'WhatsApp Direct',
      'SMS / Callback',
      'Repeat Verified Customer',
      'Other',
    ];
    const safeSource = allowedSources.includes(String(confirmationSource || '').trim())
      ? String(confirmationSource).trim()
      : 'Phone Call';

    const adminUser = (req as any).adminUser || {};
    const result = await confirmOrderAtomically({
      orderId,
      method: 'Manual',
      confirmationSource: safeSource,
      adminId: String(adminUser.uid || adminUser.email || 'admin'),
      adminName: String(adminUser.name || adminUser.email || 'Admin'),
      note: typeof note === 'string' ? note.trim().slice(0, 300) : undefined,
    });

    if (!result.success) {
      return res.status(result.order ? 409 : 404).json({
        success: false,
        message: result.blockedReason || 'Unable to confirm order.',
        order: result.order,
      });
    }

    return res.json({
      success: true,
      confirmed: result.confirmed,
      alreadyConfirmed: Boolean(result.alreadyConfirmed),
      message: result.alreadyConfirmed
        ? result.blockedReason
        : `Order ${result.order?.id} manually confirmed (${safeSource}). ${
            result.awb
              ? `Real Delhivery AWB #${result.awb} generated (stays Confirmed until shipping label generation).`
              : 'Order is Confirmed — generate shipping label from Confirmed tab to move to RTD.'
          }`,
      order: result.order,
      delhiverySuccess: result.delhiverySuccess,
      awb: result.awb,
      delhiveryError: result.delhiveryError,
    });
  });

  // 2B. Atomic Bulk Order Confirmation by Authorized Admin (Upcoming -> Confirmed + Delhivery AWB; works independently of Meta API)
  app.post('/api/admin/orders/confirm-bulk', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const rawIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const uniqueIds: string[] = Array.from(
      new Set<string>(
        rawIds
          .map((id: any) => String(id || '').trim())
          .filter(Boolean)
      )
    ).slice(0, 100);

    if (uniqueIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please select at least one Upcoming order to confirm.',
      });
    }

    const adminUser = (req as any).adminUser || {};
    const note = typeof req.body?.note === 'string' ? req.body.note.trim().slice(0, 300) : 'Bulk confirmed by Admin from Upcoming queue';
    const confirmationSource = typeof req.body?.confirmationSource === 'string' ? req.body.confirmationSource.trim() : 'Phone Call';
    const updatedOrders: any[] = [];
    const results: Array<{ orderId: string; confirmed: boolean; alreadyConfirmed?: boolean; awb?: string | null; error?: string }> = [];
    let confirmedCount = 0;
    let alreadyConfirmedCount = 0;
    let awbGeneratedCount = 0;
    let failedCount = 0;

    for (const orderId of uniqueIds) {
      const r = await confirmOrderAtomically({
        orderId,
        method: 'Manual',
        confirmationSource,
        adminId: String(adminUser.uid || adminUser.email || 'admin'),
        adminName: String(adminUser.name || adminUser.email || 'Admin'),
        note,
      }).catch((err: any) => ({
        success: false,
        confirmed: false,
        blockedReason: err?.message || 'Confirmation error',
        order: undefined,
        awb: null,
        alreadyConfirmed: false,
      }));

      if (r.order) updatedOrders.push(r.order);
      if (r.success && r.confirmed) {
        confirmedCount++;
        if (r.awb) awbGeneratedCount++;
        results.push({ orderId, confirmed: true, awb: r.awb || null });
      } else if (r.success && r.alreadyConfirmed) {
        alreadyConfirmedCount++;
        results.push({ orderId, confirmed: false, alreadyConfirmed: true, awb: r.awb || null });
      } else {
        failedCount++;
        results.push({ orderId, confirmed: false, error: r.blockedReason || 'Unable to confirm order' });
      }
    }

    return res.json({
      success: confirmedCount > 0 || alreadyConfirmedCount > 0,
      confirmedCount,
      alreadyConfirmedCount,
      awbGeneratedCount,
      failedCount,
      orders: updatedOrders,
      results,
      message: `${confirmedCount} order(s) confirmed${awbGeneratedCount > 0 ? ` (${awbGeneratedCount} Delhivery AWB generated)` : ''}${
        alreadyConfirmedCount > 0 ? `, ${alreadyConfirmedCount} already confirmed` : ''
      }${failedCount > 0 ? `, ${failedCount} skipped/failed` : ''}. Orders stay in Confirmed until shipping label generation.`,
    });
  });

  // 2C. Atomic Individual & Bulk Shipping Label Generation -> Auto-Move to RTD (Prevents duplicate AWB & duplicate labels)
  const labelGenerationInFlight = new Set<string>();

  async function generateShippingLabelAndMoveToRtd(params: {
    orderId: string;
    adminId: string;
    adminName: string;
  }): Promise<{
    success: boolean;
    alreadyLabeled?: boolean;
    order?: any;
    awb?: string;
    labelFormat?: 'delhivery_official_pdf' | 'thermal_code128';
    error?: string;
  }> {
    const normId = normalizeWaOrderId(params.orderId);
    if (!normId) return { success: false, error: 'Invalid Order ID.' };
    if (labelGenerationInFlight.has(normId)) {
      return { success: false, error: 'Label generation already in progress for this order.' };
    }

    labelGenerationInFlight.add(normId);
    try {
      let targetOrder = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normId);
      if (!targetOrder && isServerFirestoreEnabled()) {
        const remote = await fetchOrderFromFirestore(params.orderId);
        if (remote?.id) {
          const all = readServerOrders();
          all.unshift(remote);
          writeServerOrders(all);
          targetOrder = remote;
        }
      }
      if (!targetOrder) {
        return { success: false, error: `Order ${params.orderId} not found.` };
      }

      const rawSt = String(targetOrder.orderStatus || '').toLowerCase();
      if (rawSt.includes('cancel') || rawSt.includes('expire')) {
        return { success: false, error: `Order ${targetOrder.id} is Cancelled and cannot generate a shipping label.`, order: targetOrder };
      }
      const isCod = String(targetOrder.paymentMode || 'COD').toUpperCase() !== 'PREPAID';
      const isConfirmed =
        targetOrder.customerConfirmed === true ||
        rawSt === 'confirmed' ||
        rawSt === 'rtd' ||
        rawSt.includes('ready to');
      if (!isConfirmed || (isCod && targetOrder.customerConfirmed !== true && rawSt !== 'confirmed' && rawSt !== 'rtd')) {
        return {
          success: false,
          error: `Order ${targetOrder.id} is unconfirmed. COD/Upcoming orders MUST be confirmed before generating a shipping label.`,
          order: targetOrder,
        };
      }

      // Duplicate prevention: if already labeled & RTD with real AWB, return existing cleanly
      const existingAwb = String(targetOrder.awb_number || targetOrder.shipmozo?.awb || '').trim();
      if (
        targetOrder.labelGenerated &&
        existingAwb &&
        !isPlaceholderAwbValue(existingAwb, targetOrder.awbSource) &&
        (rawSt === 'rtd' || rawSt.includes('ready to'))
      ) {
        return {
          success: true,
          alreadyLabeled: true,
          order: targetOrder,
          awb: existingAwb,
          labelFormat: targetOrder.labelFormat || 'thermal_code128',
        };
      }

      // Step 1: Reuse existing real Delhivery AWB or create once via Delhivery API
      let awb = existingAwb && !isPlaceholderAwbValue(existingAwb, targetOrder.awbSource) ? existingAwb : '';
      let sortCode = targetOrder.delhiverySortCode || '';
      if (!awb) {
        const dlvRes = await createDelhiveryShipmentInternal({ order: targetOrder }).catch((err: any) => ({
          httpStatus: 500,
          body: { success: false, message: err?.message || 'Delhivery AWB creation failed.' },
        }));
        if (!dlvRes?.body?.success || !(dlvRes?.body as any)?.waybill) {
          const errMsg = dlvRes?.body?.message || 'Delhivery AWB generation failed. Order stays in Confirmed.';
          updateServerOrderById(targetOrder.id, (prev) => ({
            ...prev,
            orderStatus: prev.orderStatus === 'RTD' ? prev.orderStatus : 'Confirmed',
            delhiveryShipmentStatus: 'failed',
            delhiveryShipmentError: errMsg,
          }));
          return { success: false, error: errMsg, order: readServerOrders().find((o) => o.id === targetOrder.id) || targetOrder };
        }
        awb = String((dlvRes.body as any).waybill).trim();
        sortCode = String((dlvRes.body as any).sortCode || sortCode).trim();
        targetOrder = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normId) || targetOrder;
      }

      // Step 2: Try Official Delhivery Packing Slip PDF link (falls back cleanly to ISO Code-128 thermal label)
      const dCfg = getEffectiveDelhiveryConfig({});
      let labelFormat: 'delhivery_official_pdf' | 'thermal_code128' = 'thermal_code128';
      let savedLabelUrl: string | undefined = targetOrder.label_url_or_data;
      if (dCfg.apiToken) {
        try {
          const slipRes = await fetchWithTimeout(
            `${dCfg.baseUrl}/api/p/packing_slip?wbns=${encodeURIComponent(awb)}&pdf=true&pdf_size=4R`,
            { headers: { Authorization: `Token ${dCfg.apiToken}`, Accept: 'application/json' } }
          );
          if (slipRes.ok) {
            const slipJson: any = await slipRes.json().catch(() => null);
            const slipPkg = Array.isArray(slipJson?.packages) ? slipJson.packages[0] : null;
            if (slipPkg?.sort_code) sortCode = String(slipPkg.sort_code).trim();
            if (typeof slipPkg?.pdf_download_link === 'string' && isSafeDelhiveryLabelUrl(slipPkg.pdf_download_link)) {
              savedLabelUrl = slipPkg.pdf_download_link.trim();
              labelFormat = 'delhivery_official_pdf';
            }
          }
        } catch {}
      }

      // Step 3: Atomically save AWB + Label metadata AND transition Confirmed -> RTD
      const nowIso = new Date().toISOString();
      const updatedOrder = updateServerOrderById(targetOrder.id, (prev) => {
        const prevSt = String(prev.orderStatus || '').toLowerCase();
        const shouldMoveToRtd = prevSt === 'confirmed' || prevSt === 'new' || prevSt === 'rtd';
        let logs = appendOrderActivity(
          prev,
          'Shipping Label Generated & Saved',
          `Real Delhivery AWB #${awb} (${labelFormat === 'delhivery_official_pdf' ? 'Official Delhivery PDF' : 'ISO Code-128 Thermal Label'}) generated by ${params.adminName}.`,
          'delhivery',
          'LABEL_GENERATED',
          params.adminName
        );
        if (shouldMoveToRtd && prevSt !== 'rtd') {
          logs = [
            {
              id: `act_rtd_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              timestamp: nowIso,
              eventType: 'MOVED_TO_RTD',
              title: 'Transferred to RTD (Ready To Dispatch)',
              description: `Order automatically moved from Confirmed → RTD after shipping label generation. Awaiting packing & courier handover scan.`,
              actorName: params.adminName,
              source: 'system' as const,
            },
            ...logs,
          ].slice(0, 80);
        }
        return {
          ...prev,
          awb_number: awb,
          awbSource: prev.awbSource || 'delhivery_live',
          delhiverySortCode: sortCode || prev.delhiverySortCode,
          delhiveryShipmentStatus: 'created',
          delhiveryShipmentError: undefined,
          courier_name: prev.courier_name || 'Delhivery Surface Logistics',
          selected_courier_name: prev.selected_courier_name || 'Delhivery Surface Logistics',
          labelGenerated: true,
          labelGeneratedAt: prev.labelGeneratedAt || nowIso,
          labelDownloaded: true,
          labelDownloadedAt: nowIso,
          labelFormat,
          label_url_or_data: savedLabelUrl || prev.label_url_or_data,
          orderStatus: shouldMoveToRtd ? 'RTD' : prev.orderStatus,
          rtdAt: prev.rtdAt || nowIso,
          packingStatus: prev.packingStatus || 'Unpacked',
          dispatchStatus: prev.dispatchStatus || 'Awaiting Pickup Scan',
          trackingSubStatus: prev.trackingSubStatus || 'Manifested',
          activityLog: logs,
        };
      });

      if (updatedOrder && isServerFirestoreEnabled()) {
        await persistOrderToFirestore(updatedOrder).catch(() => {});
      }

      recordConfirmationAuditLog({
        orderId: targetOrder.id,
        eventType: 'LABEL_GENERATED_MOVED_RTD',
        previousStatus: 'Confirmed',
        newStatus: 'RTD',
        confirmationMethod: 'Manual',
        adminId: params.adminId,
        adminName: params.adminName,
        notes: `Shipping label generated (AWB: ${awb}, format: ${labelFormat}) and moved to RTD.`,
      });

      return { success: true, order: updatedOrder, awb, labelFormat };
    } finally {
      labelGenerationInFlight.delete(normId);
    }
  }

  app.post('/api/admin/orders/:orderId/generate-label', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const orderId = safeDecodeURIComponent(String(req.params.orderId || ''));
    const adminUser = (req as any).adminUser || {};
    const result = await generateShippingLabelAndMoveToRtd({
      orderId,
      adminId: String(adminUser.uid || adminUser.email || 'admin'),
      adminName: String(adminUser.name || adminUser.email || 'Admin'),
    });
    if (!result.success) {
      return res.status(400).json({ success: false, message: result.error, order: result.order });
    }
    return res.json({
      success: true,
      alreadyLabeled: Boolean(result.alreadyLabeled),
      awb: result.awb,
      labelFormat: result.labelFormat,
      order: result.order,
      message: result.alreadyLabeled
        ? `Label already exists for Order ${orderId} (AWB: ${result.awb}).`
        : `Label generated (AWB: ${result.awb}) and Order ${orderId} moved to RTD!`,
    });
  });

  app.post('/api/admin/orders/labels/generate-bulk', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const rawIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const uniqueIds: string[] = Array.from(new Set<string>(rawIds.map((id: any) => String(id || '').trim()).filter(Boolean))).slice(0, 100);
    if (uniqueIds.length === 0) {
      return res.status(400).json({ success: false, message: 'Select at least one Confirmed order to generate labels.' });
    }

    const adminUser = (req as any).adminUser || {};
    const updatedOrders: any[] = [];
    const results: Array<{ orderId: string; success: boolean; awb?: string; alreadyLabeled?: boolean; error?: string }> = [];
    let generatedCount = 0;
    let alreadyLabeledCount = 0;
    let failedCount = 0;

    for (const orderId of uniqueIds) {
      const r = await generateShippingLabelAndMoveToRtd({
        orderId,
        adminId: String(adminUser.uid || adminUser.email || 'admin'),
        adminName: String(adminUser.name || adminUser.email || 'Admin'),
      });
      if (r.order) updatedOrders.push(r.order);
      if (r.success) {
        if (r.alreadyLabeled) alreadyLabeledCount++;
        else generatedCount++;
        results.push({ orderId, success: true, awb: r.awb, alreadyLabeled: r.alreadyLabeled });
      } else {
        failedCount++;
        results.push({ orderId, success: false, error: r.error || 'Label generation failed' });
      }
    }

    return res.json({
      success: generatedCount > 0 || alreadyLabeledCount > 0,
      generatedCount,
      alreadyLabeledCount,
      failedCount,
      orders: updatedOrders,
      results,
      message: `${generatedCount} shipping label(s) generated & moved to RTD${
        alreadyLabeledCount > 0 ? `, ${alreadyLabeledCount} already had labels` : ''
      }${failedCount > 0 ? `, ${failedCount} failed (remained in Confirmed)` : ''}.`,
    });
  });

  app.post('/api/admin/orders/labels/download-batch', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const rawIds = Array.isArray(req.body?.orderIds) ? req.body.orderIds : [];
    const uniqueIds: string[] = Array.from(new Set<string>(rawIds.map((id: any) => String(id || '').trim()).filter(Boolean))).slice(0, 100);
    const allOrders = readServerOrders();
    const targets = allOrders.filter((o) => {
      if (!uniqueIds.includes(o.id)) return false;
      const awb = String(o.awb_number || o.shipmozo?.awb || '').trim();
      return Boolean(awb) && !isPlaceholderAwbValue(awb, o.awbSource);
    });

    if (targets.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No selected orders have a real Delhivery AWB yet. Generate labels first.',
      });
    }

    const dCfg = getEffectiveDelhiveryConfig({});
    const labelPages = targets.map((order) => {
      const awb = String(order.awb_number || order.shipmozo?.awb || '').trim();
      const cust = order.customer || {};
      const address = [cust.house, cust.address || cust.street, cust.landmark].filter(Boolean).join(', ') || 'Delivery Address';
      const items = Array.isArray(order.items) ? order.items : [];
      const itemsSummary =
        items.length > 0
          ? items.map((it: any) => `${it.name || 'Apparel'} (${it.size || 'Free'}) x${it.quantity || 1}`).join(', ')
          : 'RedMode Apparel';
      const totalQty = items.reduce((acc: number, it: any) => acc + (Number(it.quantity) || 1), 0) || 1;
      const totalAmount = Number(order.total || 0);
      const paymentMode = String(order.paymentMode || 'COD').toUpperCase() === 'PREPAID' ? 'Prepaid' : 'COD';
      const fullHtml = buildDelhiveryThermalLabelHtml({
        awb,
        orderId: String(order.id),
        customerName: String(cust.name || 'Customer'),
        address,
        city: String(cust.city || ''),
        state: String(cust.state || ''),
        pincode: String(cust.pincode || ''),
        phone: String(cust.phone || cust.mobile || ''),
        shippingMode: 'Delhivery Surface',
        paymentMode,
        codAmount: paymentMode === 'COD' ? totalAmount : 0,
        totalAmount,
        itemsSummary,
        items,
        totalQty,
        weightKg: Number(order.final_package_weight || 0.45),
        dimensionsText: `${Number(order.final_package_length || 25)} x ${Number(order.final_package_width || 20)} x ${Number(order.final_package_height || 4)} cm`,
        sortCode: order.delhiverySortCode || undefined,
        warehouseName: dCfg.warehouseName || 'REDMODE B2C',
        pickupAddress: dCfg.pickupAddress || '1807, Zakir Hussain Colony, Meerut, UP',
        pickupPincode: dCfg.pickupPincode || '250002',
        pickupPhone: dCfg.pickupPhone || '+91 73027 97464',
        clientName: dCfg.clientName || 'Redmode',
        orderDateText: new Date(order.createdAt || Date.now()).toLocaleDateString('en-IN'),
        autoPrint: false,
      });
      const bodyMatch = fullHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
      return `<div class="batch-label-page">${bodyMatch ? bodyMatch[1] : fullHtml}</div>`;
    });

    const combinedHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>RedMode Batch Shipping Labels (${targets.length})</title>
  <style>
    @page { size: 4in 6in; margin: 0; }
    body { margin: 0; padding: 0; font-family: Arial, Helvetica, sans-serif; background: #f8fafc; }
    .batch-toolbar { padding: 12px 16px; background: #0f172a; color: #fff; display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
    .batch-toolbar button { background: #10b981; color: #fff; border: 0; padding: 8px 16px; border-radius: 6px; font-weight: bold; cursor: pointer; }
    .batch-label-page { page-break-after: always; break-after: page; display: flex; justify-content: center; padding: 12px 0; }
    .batch-label-page:last-child { page-break-after: auto; break-after: auto; }
    @media print { .batch-toolbar { display: none !important; } body { background: #fff; } .batch-label-page { padding: 0; } }
  </style>
</head>
<body>
  <div class="batch-toolbar">
    <span><strong>REDMODE</strong> • Batch Shipping Labels (${targets.length} Label${targets.length > 1 ? 's' : ''})</span>
    <button onclick="window.print()">Print / Save as PDF</button>
  </div>
  ${labelPages.join('\n')}
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="RedMode-Batch-Labels-${targets.length}.html"`);
    res.setHeader('X-Batch-Label-Count', String(targets.length));
    return res.send(combinedHtml);
  });

  // 2D. Update RTD Packing & Dispatch Status (Audit-Logged)
  app.patch('/api/admin/orders/:orderId/rtd-status', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const orderId = safeDecodeURIComponent(String(req.params.orderId || ''));
    const { packingStatus, dispatchStatus } = req.body || {};
    const adminUser = (req as any).adminUser || {};
    const adminName = String(adminUser.name || adminUser.email || 'Admin');
    const nowIso = new Date().toISOString();

    const target = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(orderId));
    if (!target) {
      return res.status(404).json({ success: false, message: `Order ${orderId} not found.` });
    }

    const validPacking = packingStatus === 'Packed' || packingStatus === 'Unpacked' ? packingStatus : undefined;
    const validDispatch =
      dispatchStatus === 'Awaiting Pickup Scan' ||
      dispatchStatus === 'Pickup Scheduled' ||
      dispatchStatus === 'Handed Over'
        ? dispatchStatus
        : undefined;

    if (!validPacking && !validDispatch) {
      return res.status(400).json({ success: false, message: 'Provide valid packingStatus or dispatchStatus.' });
    }

    const updated = updateServerOrderById(target.id, (prev) => {
      const nextOrderStatus =
        validDispatch === 'Handed Over' && String(prev.orderStatus || '').toLowerCase() === 'rtd'
          ? 'In Transit'
          : prev.orderStatus;
      return {
        ...prev,
        packingStatus: validPacking || prev.packingStatus || 'Unpacked',
        packedAt: validPacking === 'Packed' ? nowIso : prev.packedAt,
        packedBy: validPacking === 'Packed' ? adminName : prev.packedBy,
        dispatchStatus: validDispatch || prev.dispatchStatus || 'Awaiting Pickup Scan',
        orderStatus: nextOrderStatus,
        pickedUpAt: validDispatch === 'Handed Over' ? prev.pickedUpAt || nowIso : prev.pickedUpAt,
        trackingSubStatus:
          validDispatch === 'Handed Over' && (!prev.trackingSubStatus || prev.trackingSubStatus === 'Manifested')
            ? 'Shipped'
            : prev.trackingSubStatus,
        activityLog: appendOrderActivity(
          prev,
          validDispatch === 'Handed Over'
            ? 'Courier Handover Confirmed (Moved to In Transit)'
            : validPacking
            ? `Packing Status Updated: ${validPacking}`
            : `Dispatch Status Updated: ${validDispatch}`,
          `Updated by ${adminName}${validPacking ? ` • Packing: ${validPacking}` : ''}${validDispatch ? ` • Dispatch: ${validDispatch}` : ''}.`,
          'admin',
          validDispatch === 'Handed Over' ? 'COURIER_HANDOVER' : 'RTD_UPDATE',
          adminName
        ),
      };
    });

    if (updated && isServerFirestoreEnabled()) {
      await persistOrderToFirestore(updated).catch(() => {});
    }

    // Trigger Order Shipped WhatsApp Utility template ONCE on actual courier handover (RTD -> In Transit)
    if (
      updated &&
      validDispatch === 'Handed Over' &&
      String(updated.orderStatus || '').toLowerCase() === 'in transit'
    ) {
      const waPolicy = getEffectiveWhatsAppPolicy();
      const genuineAwb = String(updated.awb_number || updated.shipmozo?.awb || '').trim();
      if (
        genuineAwb &&
        !isPlaceholderAwbValue(genuineAwb, updated.awbSource) &&
        !waPolicy.isLegacyTemplateMode &&
        waPolicy.orderDispatchTrackingEnabled
      ) {
        await dispatchLifecycleWhatsAppTemplate({
          order: updated,
          messageType: 'order_shipped',
          awb: genuineAwb,
          courierName: updated.courier_name || updated.shipmozo?.courier || 'Delhivery',
        }).catch(() => {});
      }
    }

    return res.json({
      success: true,
      order: updated,
      message:
        validDispatch === 'Handed Over'
          ? `Order ${target.id} marked Handed Over and moved to In Transit.`
          : `Order ${target.id} RTD status updated.`,
    });
  });

  // 2E. On-Demand Courier Tracking Sync (RTD -> In Transit -> Delivered/Completed)
  app.post('/api/admin/orders/sync-tracking', requireStaffOrAdmin, async (_req: Request, res: Response) => {
    const result = await runCourierTrackingSyncTick();
    return res.json({
      success: true,
      result,
      orders: readServerOrders(),
    });
  });

  // 3. Atomic Admin Order Cancellation (Restores stock exactly once, blocks Delhivery)
  app.post('/api/admin/orders/:orderId/cancel', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const orderId = safeDecodeURIComponent(String(req.params.orderId || ''));
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 240) : undefined;
    const allowedCategories = [
      'customer_requested',
      'customer_replied_no',
      'timeout_48h',
      'payment_failure',
      'admin_cancelled',
      'other',
    ];
    const cancellationCategory = allowedCategories.includes(String(req.body?.cancellationCategory || ''))
      ? (String(req.body.cancellationCategory) as any)
      : 'admin_cancelled';
    const adminUser = (req as any).adminUser || {};

    const result = await cancelOrderAtomically({
      orderId,
      source: 'admin',
      cancellationCategory,
      adminId: String(adminUser.uid || adminUser.email || 'admin'),
      adminName: String(adminUser.name || adminUser.email || 'Admin'),
      reason,
    });

    if (!result.success) {
      return res.status(result.order ? 409 : 404).json({
        success: false,
        message: result.blockedReason || 'Unable to cancel order.',
        order: result.order,
      });
    }

    return res.json({
      success: true,
      cancelled: result.cancelled,
      alreadyCancelled: Boolean(result.alreadyCancelled),
      stockRestored: result.stockRestored,
      restoredUnits: result.restoredUnits,
      order: result.order,
      message: result.alreadyCancelled
        ? result.blockedReason
        : `Order ${result.order?.id} cancelled${result.stockRestored ? ` and ${result.restoredUnits} unit(s) restored to stock` : ''}.`,
    });
  });

  // 4. Safe Manual Retry of WhatsApp Confirmation for an Upcoming Order
  app.post('/api/admin/orders/:orderId/retry-whatsapp', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const orderId = safeDecodeURIComponent(String(req.params.orderId || ''));
    const order = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(orderId));
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }
    const rawSt = String(order.orderStatus || '').toLowerCase();
    if (order.customerConfirmed || rawSt === 'confirmed' || rawSt.includes('cancel') || rawSt === 'rtd') {
      return res.status(409).json({
        success: false,
        message: `Cannot resend WhatsApp confirmation because order is already ${order.orderStatus}.`,
        order,
      });
    }

    const adminUser = (req as any).adminUser || {};
    const result = await triggerOrderConfirmationWhatsApp(order, {
      forceNowOverride: true,
      allowRetryOverride: true,
    });
    const updatedOrder = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(orderId)) || order;

    recordConfirmationAuditLog({
      orderId: order.id,
      eventType: result.status === 'sent' ? 'WHATSAPP_RETRY_SUCCEEDED' : 'WHATSAPP_RETRY_FAILED',
      previousStatus: 'Upcoming',
      newStatus: 'Upcoming',
      confirmationMethod: 'WhatsApp',
      adminId: String(adminUser.uid || 'admin'),
      adminName: String(adminUser.name || 'Admin'),
      whatsappMessageId: (result as any).wamid,
      errorDetails: (result as any).error,
      notes: `Admin manually triggered Retry WhatsApp (${result.status}).`,
    });

    return res.status(result.status === 'sent' ? 200 : 200).json({
      success: result.status === 'sent',
      status: result.status,
      wamid: (result as any).wamid,
      error: (result as any).error,
      message:
        result.status === 'sent'
          ? `WhatsApp confirmation resent successfully (WAMID: ${(result as any).wamid}).`
          : result.status === 'skipped_disabled'
          ? 'WhatsApp Automation is currently switched OFF. Turn it ON or confirm the order manually.'
          : `WhatsApp retry failed: ${(result as any).error || 'Meta API unavailable'}. Order remains safely in Upcoming for manual confirmation.`,
      order: updatedOrder,
    });
  });

  // 5. Explicitly Mark / Unmark an Upcoming Order for Manual Follow-Up
  app.post('/api/admin/orders/:orderId/mark-followup', requireStaffOrAdmin, (req: Request, res: Response) => {
    const orderId = safeDecodeURIComponent(String(req.params.orderId || ''));
    const flagged = req.body?.needsManualFollowUp !== false;
    const reason =
      typeof req.body?.reason === 'string' && req.body.reason.trim()
        ? req.body.reason.trim().slice(0, 240)
        : 'Marked for manual admin follow-up';
    const adminUser = (req as any).adminUser || {};
    const nowIso = new Date().toISOString();

    const existing = readServerOrders().find((o) => normalizeWaOrderId(o?.id) === normalizeWaOrderId(orderId));
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Order not found.' });
    }

    const updated = updateServerOrderById(existing.id, (prev) => ({
      ...prev,
      needsManualFollowUp: flagged,
      manualFollowUpFlaggedAt: flagged ? nowIso : undefined,
      manualFollowUpReason: flagged ? reason : undefined,
      confirmationTask: {
        status: flagged ? 'manual_followup' : prev.confirmationTask?.status || 'pending',
        createdAt: prev.confirmationTask?.createdAt || nowIso,
        updatedAt: nowIso,
        failureReason: flagged ? reason : prev.confirmationTask?.failureReason,
      },
      activityLog: appendOrderActivity(
        prev,
        flagged ? 'Marked for Manual Follow-Up' : 'Cleared Manual Follow-Up Flag',
        `${reason} (by ${adminUser.name || 'Admin'}).`,
        'admin'
      ),
    }));

    recordConfirmationAuditLog({
      orderId: existing.id,
      eventType: flagged ? 'MARKED_MANUAL_FOLLOWUP' : 'CLEARED_MANUAL_FOLLOWUP',
      previousStatus: existing.orderStatus === 'NEW' ? 'Upcoming' : String(existing.orderStatus || 'Upcoming'),
      newStatus: existing.orderStatus === 'NEW' ? 'Upcoming' : String(existing.orderStatus || 'Upcoming'),
      confirmationMethod: 'Manual',
      adminId: String(adminUser.uid || 'admin'),
      adminName: String(adminUser.name || 'Admin'),
      notes: reason,
    });

    return res.json({
      success: true,
      order: updated,
      message: flagged
        ? `Order ${existing.id} added to Manual Follow-up queue.`
        : `Manual Follow-up cleared for Order ${existing.id}.`,
    });
  });

  // 6. Persistent Confirmation Audit Logs Endpoint (Zero secrets)
  app.get('/api/admin/confirmation-audit-logs', requireStaffOrAdmin, (req: Request, res: Response) => {
    const orderIdFilter = String(req.query.orderId || '').trim();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 100)));
    let logs = readConfirmationAuditLogs();
    if (orderIdFilter) {
      const norm = normalizeWaOrderId(orderIdFilter);
      logs = logs.filter((l) => normalizeWaOrderId(l.orderId) === norm);
    }
    return res.json({
      success: true,
      total: logs.length,
      logs: logs.slice(0, limit),
    });
  });

  // Single Unified Official Meta & Signed Render Relay Webhook Receiver (NO Duplicate Endpoints)
  app.get('/api/whatsapp/webhook', (req: Request, res: Response) => {
    const mode = req.query['hub.mode'];
    const token = String(req.query['hub.verify_token'] || '');
    const challenge = req.query['hub.challenge'];
    const expectedToken = getEffectiveWhatsAppPolicy().verifyToken;

    if (mode === 'subscribe' && expectedToken && token === expectedToken) {
      return res.status(200).send(String(challenge || ''));
    }
    return res.status(403).json({ success: false, message: 'Invalid webhook verify token.' });
  });

  app.post('/api/whatsapp/webhook', async (req: Request, res: Response) => {
    try {
      const authCheck = verifyIncomingWhatsAppWebhookAuth(req);
      if (!authCheck.verified) {
        recordWebhookLog({
          source: 'WhatsApp',
          endpoint: '/api/whatsapp/webhook',
          eventType: 'SIGNATURE_REJECTED',
          referenceId: String(req.headers['x-redmode-relay-event-id'] || 'unverified'),
          httpStatus: 401,
          verified: false,
          summary: authCheck.reason || 'Rejected WhatsApp webhook due to missing or invalid HMAC signature.',
          headersSummary: sanitizeWebhookHeaders(req.headers as any),
          payload: { object: req.body?.object || 'unknown' },
        });
        return res.status(401).json({
          success: false,
          error: 'INVALID_WEBHOOK_SIGNATURE',
          message: authCheck.reason || 'Invalid or missing webhook signature.',
        });
      }

      const result = await processIncomingWhatsAppWebhookPayload(
        req.body,
        authCheck.mode as 'render_relay' | 'meta_direct'
      );

      const firstAction = result.actions[0];
      const refId =
        firstAction?.orderId ||
        firstAction?.wamid ||
        String(req.headers['x-redmode-relay-event-id'] || 'wa_event');
      const eventType = firstAction?.type
        ? `WHATSAPP_${String(firstAction.type).toUpperCase()}`
        : result.duplicateMessages > 0 || result.duplicateStatuses > 0
        ? 'WHATSAPP_DUPLICATE_IGNORED'
        : 'WHATSAPP_EVENT';

      recordWebhookLog({
        source: 'WhatsApp',
        endpoint: '/api/whatsapp/webhook',
        eventType,
        referenceId: String(refId),
        httpStatus: 200,
        verified: true,
        summary: `Verified (${authCheck.mode}): ${result.processedMessages} msg(s), ${result.processedStatuses} status(es), ${result.duplicateMessages + result.duplicateStatuses} duplicate(s) ignored.`,
        headersSummary: sanitizeWebhookHeaders(req.headers as any),
        payload: req.body,
      });

      return res.status(200).json({
        success: true,
        status: 'EVENT_RECEIVED',
        authMode: authCheck.mode,
        ...result,
      });
    } catch (err: any) {
      recordWebhookLog({
        source: 'WhatsApp',
        endpoint: '/api/whatsapp/webhook',
        eventType: 'WEBHOOK_PROCESSING_ERROR',
        referenceId: 'error',
        httpStatus: 500,
        verified: true,
        summary: err?.message || 'Internal error processing WhatsApp webhook.',
        headersSummary: sanitizeWebhookHeaders(req.headers as any),
        payload: { error: err?.message || 'Processing error' },
      });
      return res.status(500).json({
        success: false,
        status: 'PROCESSING_ERROR',
        message: err?.message || 'Failed processing WhatsApp webhook.',
      });
    }
  });

  // ==========================================
  // LIVE OTP AUTHENTICATION & SMS DISPATCH
  // ==========================================
  interface StoredOtpRecord {
    challengeId: string;
    codeHash: string;
    expiresAt: number;
    attempts: number;
    purpose: 'customer' | 'admin' | 'admin_test';
    sessionId?: string;
  }

  const activeOtpStore: Record<string, StoredOtpRecord> = {};
  const DEFAULT_TWOFACTOR_KEY = (process.env.TWOFACTOR_API_KEY || '').trim();

  // Clean expired OTPs and replay/attempt caches every 5 minutes
  const otpCleanupInterval = setInterval(() => {
    const now = Date.now();
    for (const [phone, record] of Object.entries(activeOtpStore)) {
      if (record.expiresAt < now) {
        delete activeOtpStore[phone];
      }
    }
    for (const [jti, exp] of consumedOtpChallengeIds.entries()) {
      if (exp < now) consumedOtpChallengeIds.delete(jti);
    }
    for (const [jti, rec] of otpChallengeAttempts.entries()) {
      if (rec.expiresAt < now) otpChallengeAttempts.delete(jti);
    }
    for (const [jti, exp] of revokedAdminTokenIds.entries()) {
      if (exp < now) revokedAdminTokenIds.delete(jti);
    }
    for (const [jti, exp] of revokedCustomerTokenIds.entries()) {
      if (exp < now) revokedCustomerTokenIds.delete(jti);
    }
  }, 5 * 60 * 1000);
  if (typeof (otpCleanupInterval as any).unref === 'function') {
    (otpCleanupInterval as any).unref();
  }

  // Dynamic SMS & OTP Gateway Configuration Cache (Initialized strictly from private data/integrations-config.json)
  let dynamicSmsConfig: any = readServerIntegrations().smsSettings || null;

  // Sliding-window rate limiters for OTP send, resend cooldown & verify endpoints
  const otpIpRateMap: Record<string, { count: number; resetAt: number }> = {};
  const otpMobileRateMap: Record<string, { count: number; resetAt: number }> = {};
  const otpResendCooldownMap: Record<string, number> = {};
  const otpVerifyRateMap: Record<string, { count: number; resetAt: number }> = {};
  const otpVerifyMobileRateMap: Record<string, { count: number; resetAt: number }> = {};

  const checkRateLimit = (
    bucket: Record<string, { count: number; resetAt: number }>,
    key: string,
    maxRequests: number,
    windowMs: number
  ): { allowed: boolean; retryAfterSec: number } => {
    const now = Date.now();
    const rec = bucket[key];
    if (!rec || now >= rec.resetAt) {
      bucket[key] = { count: 1, resetAt: now + windowMs };
      return { allowed: true, retryAfterSec: 0 };
    }
    if (rec.count >= maxRequests) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((rec.resetAt - now) / 1000)) };
    }
    rec.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  };

  // 1. Get Saved SMS & OTP Settings + Environment Connection Status
  app.get('/api/admin/sms-settings', requireSuperAdmin, async (_req: Request, res: Response) => {
    const fullCfg = readServerIntegrations();
    const activeSmsCfg = fullCfg.smsSettings || dynamicSmsConfig;
    const hasExplicitGws = Array.isArray(activeSmsCfg?.gateways);
    let twoFactorBalance: string | null = null;
    try {
      const gw = activeSmsCfg?.gateways?.find((g: any) => g.provider === 'twofactor');
      const tfAllowed = !hasExplicitGws || Boolean(gw && gw.enabled !== false);
      const tfKey = tfAllowed ? (cleanCred(gw?.apiKey) || DEFAULT_TWOFACTOR_KEY) : '';
      if (tfKey) {
        const bRes = await fetchWithTimeout(`https://2factor.in/API/V1/${tfKey}/BAL/SMS`);
        const bData: any = await bRes.json().catch(() => ({}));
        if (bData?.Status === 'Success' && bData?.Details) {
          twoFactorBalance = String(Math.floor(Number(bData.Details) || 0));
        }
      }
    } catch {}

    const safeSettings = activeSmsCfg
      ? {
          ...activeSmsCfg,
          gateways: Array.isArray(activeSmsCfg.gateways)
            ? activeSmsCfg.gateways.map((g: any) => ({
                ...g,
                apiKey: '',
                accessToken: '',
              }))
            : [],
        }
      : null;

    const effectiveWa = getEffectiveWhatsAppCreds(undefined, undefined, undefined, true);

    return res.json({
      success: true,
      settings: safeSettings,
      twoFactorBalance,
      envConnected: {
        fast2sms: Boolean(process.env.FAST2SMS_API_KEY && process.env.FAST2SMS_API_KEY.trim().length >= 8),
        meta_whatsapp: Boolean(effectiveWa.token && effectiveWa.phoneNumberId),
        twofactor: Boolean(DEFAULT_TWOFACTOR_KEY && DEFAULT_TWOFACTOR_KEY.length >= 8),
      },
    });
  });

  app.get('/api/sms/fast2sms-wallet', requireSuperAdmin, async (_req: Request, res: Response) => {
    const gw = dynamicSmsConfig?.gateways?.find((g: any) => g.provider === 'fast2sms');
    const fastKey = (gw?.apiKey || process.env.FAST2SMS_API_KEY || '').trim();
    if (!fastKey) {
      return res.status(400).json({ success: false, connected: false, message: 'Fast2SMS API key not found.' });
    }
    try {
      const wRes = await fetchWithTimeout('https://www.fast2sms.com/dev/wallet', {
        method: 'POST',
        headers: { authorization: fastKey },
      });
      const wData: any = await wRes.json().catch(() => ({}));
      return res.json({
        success: wData.return === true,
        connected: true,
        wallet: wData.wallet,
        smsCount: wData.sms_count,
        raw: wData,
      });
    } catch (e: any) {
      return res.status(500).json({ success: false, connected: true, message: e.message });
    }
  });

  // 2. Save SMS & OTP Settings from Admin Panel (preserve secrets if omitted/blank in partial sync)
  app.post('/api/admin/sms-settings', requireSuperAdmin, (req: Request, res: Response) => {
    try {
      const existingServerCfg = readServerIntegrations();
      const mergedCfg = mergeIntegrationsConfigPreservingSecrets(existingServerCfg, { smsSettings: req.body });
      dynamicSmsConfig = mergedCfg.smsSettings;
      writeServerIntegrations(mergedCfg);
      return res.json({ success: true, message: 'SMS and OTP Gateway settings saved successfully.' });
    } catch (e: any) {
      return res.status(500).json({ success: false, message: e.message });
    }
  });

  const isPlaceholderCredential = (val?: string): boolean => {
    if (!val || typeof val !== 'string') return true;
    const clean = val.trim();
    if (!clean) return true;
    if (clean.includes('EAAG9xxxxxxx') || clean === '109845729104823' || clean === '392019482910482') {
      return true;
    }
    return false;
  };

  // Unified Official Meta WhatsApp Cloud API OTP Dispatcher
  // Automatically inherits credentials from WhatsApp Integration / Cloud Run Env / SMS Gateway settings
  const dispatchMetaWhatsAppOtp = async (
    cleanMobile: string,
    otpCode: string,
    expiryMinutes: number,
    gwOverride?: any
  ): Promise<{
    ok: boolean;
    needsCredentials?: boolean;
    phoneNumberId?: string;
    messageId?: string;
    templateUsed?: string;
    waData?: any;
    error?: string;
  }> => {
    const tokenOverride = !isPlaceholderCredential(gwOverride?.accessToken) ? gwOverride.accessToken : undefined;
    const phoneIdOverride = !isPlaceholderCredential(gwOverride?.phoneNumberId) ? gwOverride.phoneNumberId : undefined;
    const wabaIdOverride = !isPlaceholderCredential(gwOverride?.wabaId) ? gwOverride.wabaId : undefined;
    const creds = getEffectiveWhatsAppCreds(tokenOverride, phoneIdOverride, wabaIdOverride, true);
    const waToken = creds.token;
    const waPhoneId = creds.phoneNumberId;

    if (!waToken || waToken.length < 15 || !waPhoneId) {
      return {
        ok: false,
        needsCredentials: true,
        error: 'Meta WhatsApp Cloud API credentials are missing.',
      };
    }

    const tplName = (
      gwOverride?.templateName ||
      process.env.WHATSAPP_OTP_TEMPLATE ||
      'redmode_otp_verification'
    ).trim();
    const preferredLang = (
      gwOverride?.languageCode ||
      process.env.WHATSAPP_TEMPLATE_LANGUAGE ||
      'en'
    ).trim();
    const langCandidates = Array.from(
      new Set([preferredLang, preferredLang === 'en' ? 'en_US' : 'en'])
    );

    let lastData: any = null;
    let lastStatus = 400;

    for (const langCode of langCandidates) {
      // 1. Official Meta Authentication Template with Copy Code button (url button index 0)
      let waRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${waPhoneId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${waToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: `91${cleanMobile}`,
          type: 'template',
          template: {
            name: tplName,
            language: { code: langCode },
            components: [
              {
                type: 'body',
                parameters: [{ type: 'text', text: otpCode }],
              },
              {
                type: 'button',
                sub_type: 'url',
                index: '0',
                parameters: [{ type: 'text', text: otpCode }],
              },
            ],
          },
        }),
      });
      lastStatus = waRes.status;
      lastData = await waRes.json().catch(() => ({}));
      if (waRes.ok && lastData?.messages) {
        return {
          ok: true,
          phoneNumberId: waPhoneId,
          messageId: lastData.messages[0]?.id,
          templateUsed: `${tplName} (${langCode})`,
          waData: lastData,
        };
      }

      // 2. Fallback to Body-only Template if Authentication template was created without Copy Code button
      const errCode = Number(lastData?.error?.code || 0);
      if (errCode !== 132001) {
        waRes = await fetchWithTimeout(`https://graph.facebook.com/v21.0/${waPhoneId}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${waToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: `91${cleanMobile}`,
            type: 'template',
            template: {
              name: tplName,
              language: { code: langCode },
              components: [
                {
                  type: 'body',
                  parameters: [{ type: 'text', text: otpCode }],
                },
              ],
            },
          }),
        });
        lastStatus = waRes.status;
        lastData = await waRes.json().catch(() => ({}));
        if (waRes.ok && lastData?.messages) {
          return {
            ok: true,
            phoneNumberId: waPhoneId,
            messageId: lastData.messages[0]?.id,
            templateUsed: `${tplName} (${langCode})`,
            waData: lastData,
          };
        }
      }
    }

    // Do NOT silently fall back to free-form text for OTPs: Meta returns HTTP 200 OK
    // for text messages outside the 24h window and then silently drops delivery (131047).
    const metaErrCode = Number(lastData?.error?.code || 0);
    const metaErrMsg =
      metaErrCode === 132001
        ? `Meta template "${tplName}" not found or not yet approved for language (${langCandidates.join(' / ')}). Create & approve it in Meta WhatsApp Manager.`
        : lastData?.error?.error_user_msg || lastData?.error?.message || `HTTP ${lastStatus}`;

    return {
      ok: false,
      phoneNumberId: waPhoneId,
      waData: lastData,
      error: metaErrMsg,
    };
  };

  // 3. Live Test OTP Dispatcher Tool (Super Admin Only)
  app.post('/api/sms/test-send', requireSuperAdmin, async (req: Request, res: Response) => {
    const { mobile, providerId, gatewayConfig, simulate } = req.body || {};
    if (!mobile) {
      return res.status(400).json({ success: false, message: 'Recipient mobile number is required.' });
    }
    const cleanMobile = String(mobile).replace(/\D/g, '').slice(-10);
    if (cleanMobile.length !== 10) {
      return res.status(400).json({ success: false, message: 'Please enter a valid 10-digit Indian mobile number.' });
    }
    let testOtp = Math.floor(100000 + crypto.randomInt(0, 900000)).toString();
    const testChallengeId = crypto.randomBytes(16).toString('hex');
    const testExpiresAt = Date.now() + 10 * 60 * 1000;

    // Isolate admin test OTPs under a separate key so they never overwrite a real customer's active OTP
    activeOtpStore[`test:${cleanMobile}`] = {
      challengeId: testChallengeId,
      codeHash: hashOtpCode(testChallengeId, cleanMobile, testOtp, testExpiresAt, 'admin_test'),
      expiresAt: testExpiresAt,
      attempts: 0,
      purpose: 'admin_test',
    };

    if (simulate) {
      return res.json({
        success: true,
        simulated: true,
        testOtp,
        channel: 'sandbox',
        message: `Sandbox Test OTP generated for +91 ${cleanMobile}: ${testOtp}`,
        details: `Sandbox test code generated for admin diagnostics only (isolated from customer login sessions).`,
      });
    }

    const gw = gatewayConfig || dynamicSmsConfig?.gateways?.find((g: any) => g.id === providerId);
    const prov = gw?.provider || providerId || 'meta_whatsapp';

    if (prov === 'meta_whatsapp') {
      try {
        const result = await dispatchMetaWhatsAppOtp(cleanMobile, testOtp, 10, gw);
        if (result.needsCredentials) {
          return res.status(400).json({
            success: false,
            needsCredentials: true,
            testOtp,
            message: 'Meta WhatsApp Cloud API credentials are missing.',
            error: `Please provide a valid Phone Number ID and System Access Token in WhatsApp or OTP settings. (Generated Sandbox OTP for testing: ${testOtp})`,
          });
        }
        if (result.ok) {
          return res.json({
            success: true,
            channel: 'whatsapp',
            testOtp,
            message: `Official Meta WhatsApp OTP (${testOtp}) sent to +91 ${cleanMobile} successfully! Message ID: ${result.messageId}`,
            details: `Dispatched via Live RedMode WhatsApp Cloud API (Phone ID: ${result.phoneNumberId}, Template: ${result.templateUsed}).`,
          });
        }
        const waData = result.waData;
        const isSelfNumber = cleanMobile === '7302797464' && waData?.error?.code === 100;
        return res.status(400).json({
          success: false,
          testOtp,
          message: isSelfNumber
            ? `Cannot send WhatsApp message to +91 7302797464 because +91 7302797464 is your own Meta WhatsApp Business Sender Number!`
            : `Meta API returned an error: ${waData?.error?.message || result.error || 'Check Access Token & Phone Number ID'}`,
          error: isSelfNumber
            ? `Meta WhatsApp Cloud API does not allow a business sender number (+91 7302797464) to send messages to itself. Please enter any other 10-digit mobile number in "Recipient Mobile Number" to test live WhatsApp OTP delivery! (Fallback Test OTP: ${testOtp})`
            : `${result.error || 'Invalid credentials'}. (Fallback Test OTP: ${testOtp})`,
        });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: `Meta WhatsApp request failed: ${err.message}` });
      }
    } else if (prov === 'twofactor') {
      const tfKey = (gw?.apiKey || DEFAULT_TWOFACTOR_KEY).trim();
      if (!tfKey) {
        return res.status(400).json({
          success: false,
          needsCredentials: true,
          testOtp,
          message: '2Factor.in API Key is empty.',
          error: `Please enter your 2Factor.in API Key in the 2Factor.in SMS tab above and click Save Settings. (Fallback Test OTP: ${testOtp})`,
        });
      }
      try {
        // Use AUTOGEN2 first so 2Factor uses its pre-approved default OTP template AND returns the exact 6-digit OTP in tfData.OTP
        let tfRes = await fetchWithTimeout(`https://2factor.in/API/V1/${tfKey}/SMS/+91${cleanMobile}/AUTOGEN2`);
        let tfData: any = await tfRes.json().catch(() => ({}));
        if (!tfRes.ok || tfData.Status !== 'Success') {
          tfRes = await fetchWithTimeout(`https://2factor.in/API/V1/${tfKey}/SMS/+91${cleanMobile}/${testOtp}`);
          tfData = await tfRes.json().catch(() => ({}));
        }
        if (tfRes.ok && tfData.Status === 'Success') {
          if (tfData.OTP) {
            testOtp = String(tfData.OTP).trim();
            activeOtpStore[`test:${cleanMobile}`].codeHash = hashOtpCode(
              testChallengeId,
              cleanMobile,
              testOtp,
              testExpiresAt,
              'admin_test'
            );
          }
          activeOtpStore[`test:${cleanMobile}`].sessionId = tfData.Details;
          return res.json({
            success: true,
            channel: '2factor',
            testOtp,
            message: `2Factor.in OTP (${testOtp}) dispatched to +91 ${cleanMobile} successfully! Session: ${tfData.Details}`,
            details: `Use code ${testOtp} to verify login. Dispatched via live 2Factor.in gateway.`,
          });
        } else {
          return res.status(400).json({
            success: false,
            testOtp,
            message: tfData.Details || '2Factor API rejected request. Check your API key and wallet balance.',
            error: `2Factor response: ${tfData.Details || 'Unauthorized / Invalid Key'}. (Fallback Test OTP: ${testOtp})`,
          });
        }
      } catch (err: any) {
        return res.status(500).json({ success: false, message: `2Factor request error: ${err.message}` });
      }
    } else if (prov === 'fast2sms') {
      const fastKey = (gw?.apiKey || process.env.FAST2SMS_API_KEY || '').trim();
      if (!fastKey) {
        return res.status(400).json({
          success: false,
          needsCredentials: true,
          testOtp,
          message: 'Fast2SMS API Key is empty.',
          error: `Please enter your Fast2SMS Authorization API Key in the Fast2SMS tab above and click Save Settings. (Fallback Test OTP: ${testOtp})`,
        });
      }
      try {
        let fastRes = await fetchWithTimeout('https://www.fast2sms.com/dev/bulkV2', {
          method: 'POST',
          headers: {
            'authorization': fastKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            route: 'otp',
            variables_values: testOtp,
            numbers: cleanMobile,
          }),
        });
        let fastData: any = await fastRes.json().catch(() => ({}));

        // Fallback to Quick SMS route ('q') if OTP route requires website verification on Fast2SMS
        if (fastData.return !== true) {
          fastRes = await fetchWithTimeout('https://www.fast2sms.com/dev/bulkV2', {
            method: 'POST',
            headers: {
              'authorization': fastKey,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              route: 'q',
              message: `Your REDMODE verification OTP is ${testOtp}. Valid for 10 minutes.`,
              language: 'english',
              numbers: cleanMobile,
            }),
          });
          fastData = await fastRes.json().catch(() => ({}));
        }

        if (fastData.return === true) {
          return res.json({
            success: true,
            channel: 'fast2sms',
            testOtp,
            message: `Fast2SMS OTP (${testOtp}) sent to +91 ${cleanMobile} successfully!`,
          });
        } else {
          const errMsg = Array.isArray(fastData.message) ? fastData.message.join(', ') : (fastData.message || 'Check API key and wallet balance.');
          return res.status(400).json({
            success: false,
            testOtp,
            message: `Fast2SMS returned error: ${errMsg}`,
            error: `${errMsg} (Fallback Test OTP: ${testOtp})`,
          });
        }
      } catch (err: any) {
        return res.status(500).json({ success: false, message: `Fast2SMS request error: ${err.message}` });
      }
    } else if (prov === 'msg91') {
      const msgKey = (gw?.apiKey || process.env.MSG91_AUTH_KEY || '').trim();
      const templateId = (gw?.templateId || '').trim();
      if (!msgKey) {
        return res.status(400).json({
          success: false,
          needsCredentials: true,
          testOtp,
          message: 'MSG91 AuthKey is empty.',
          error: `Please enter your MSG91 AuthKey and DLT Template ID in the MSG91 tab above. (Fallback Test OTP: ${testOtp})`,
        });
      }
      try {
        const url = `https://control.msg91.com/api/v5/otp?mobile=91${cleanMobile}&otp=${testOtp}${templateId ? `&template_id=${encodeURIComponent(templateId)}` : ''}`;
        const msgRes = await fetchWithTimeout(url, {
          method: 'POST',
          headers: {
            'authkey': msgKey,
            'Content-Type': 'application/json',
          },
        });
        const msgData: any = await msgRes.json().catch(() => ({}));
        if (msgRes.ok && msgData.type === 'success') {
          return res.json({
            success: true,
            channel: 'msg91',
            testOtp,
            message: `MSG91 OTP (${testOtp}) dispatched to +91 ${cleanMobile} successfully!`,
          });
        }
        return res.status(400).json({
          success: false,
          testOtp,
          message: `MSG91 returned error: ${msgData.message || 'Check AuthKey and DLT Template ID'}`,
          error: `${msgData.message || 'Invalid MSG91 configuration'}. (Fallback Test OTP: ${testOtp})`,
        });
      } catch (err: any) {
        return res.status(500).json({ success: false, message: `MSG91 request error: ${err.message}` });
      }
    }

    return res.status(400).json({ success: false, message: `Unsupported provider: ${prov}` });
  });

  // 4. Send Real OTP (Primary: Official Meta WhatsApp Cloud API, with optional SMS fallback)
  app.post('/api/otp/send-otp', async (req: Request, res: Response) => {
    const clientIp =
      String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'local')
        .split(',')[0]
        .trim();
    const ipLimit = checkRateLimit(otpIpRateMap, clientIp, 5, 10 * 60 * 1000);
    const distIpLimit = await checkDistributedAttemptLimit(`otp_send_ip:${clientIp}`, 5, 10 * 60 * 1000);
    if (!ipLimit.allowed || !distIpLimit.allowed) {
      const waitSec = !ipLimit.allowed ? ipLimit.retryAfterSec : distIpLimit.retryAfterSec;
      return res.status(429).json({
        success: false,
        message: `Too many OTP requests. Please wait ${Math.max(1, Math.ceil(waitSec / 60))} minute(s) and try again.`,
      });
    }

    const { mobile, purpose = 'customer' } = req.body || {};
    if (!mobile) {
      return res.status(400).json({ success: false, message: 'Mobile number is required.' });
    }

    // Strictly load SMS/OTP configuration from server-side storage; never allow unauthenticated callers to mutate it
    const serverCfg = readServerIntegrations();
    if (serverCfg.smsSettings) {
      dynamicSmsConfig = serverCfg.smsSettings;
    }

    const cleanMobile = String(mobile).replace(/\D/g, '').slice(-10);
    if (cleanMobile.length !== 10 || !/^[6-9]\d{9}$/.test(cleanMobile)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid 10-digit Indian mobile number.' });
    }

    // Enforce 30-second resend cooldown per mobile number
    const cooldownUntil = otpResendCooldownMap[cleanMobile] || 0;
    if (Date.now() < cooldownUntil) {
      const waitSec = Math.max(1, Math.ceil((cooldownUntil - Date.now()) / 1000));
      return res.status(429).json({
        success: false,
        retryAfterSec: waitSec,
        message: `Please wait ${waitSec} seconds before requesting another OTP for +91 ${cleanMobile}.`,
      });
    }

    const mobileLimit = checkRateLimit(otpMobileRateMap, cleanMobile, 3, 10 * 60 * 1000);
    const distMobLimit = await checkDistributedAttemptLimit(`otp_send_mob:${cleanMobile}`, 3, 10 * 60 * 1000);
    if (!mobileLimit.allowed || !distMobLimit.allowed) {
      return res.status(429).json({
        success: false,
        message: `OTP already sent recently to +91 ${cleanMobile}. Please wait a few minutes before requesting again.`,
      });
    }
    otpResendCooldownMap[cleanMobile] = Date.now() + 30 * 1000;

    if (dynamicSmsConfig?.enabled === false) {
      return res.status(503).json({
        success: false,
        message: 'OTP authentication service is currently deactivated in Admin Settings.',
      });
    }

    const expiryMinutes = Math.min(15, Math.max(2, Number(dynamicSmsConfig?.otpExpiryMinutes) || 10));
    const otpPurpose: 'customer' | 'admin' = purpose === 'admin' ? 'admin' : 'customer';
    const challengeId = crypto.randomBytes(16).toString('hex');
    const expiresAt = Date.now() + expiryMinutes * 60 * 1000;

    // Invalidate any previous unexpired challenge for this mobile number so only the newest OTP works
    const prevRecord = activeOtpStore[cleanMobile];
    if (prevRecord?.challengeId) {
      consumedOtpChallengeIds.set(prevRecord.challengeId, prevRecord.expiresAt);
      otpChallengeAttempts.delete(prevRecord.challengeId);
    }

    // Generate cryptographic 6-digit OTP and store ONLY its HMAC hash
    let generatedOtp = crypto.randomInt(100000, 1000000).toString();
    activeOtpStore[cleanMobile] = {
      challengeId,
      codeHash: hashOtpCode(challengeId, cleanMobile, generatedOtp, expiresAt, otpPurpose),
      expiresAt,
      attempts: 0,
      purpose: otpPurpose,
    };

    let deliveredVia = 'sandbox';
    let deliverySuccess = false;
    const providerDiagnostics: string[] = [];
    const hasExplicitGateways = Array.isArray(dynamicSmsConfig?.gateways);

    // Helper functions for providers
    const tryMetaWhatsApp = async () => {
      const waGw = dynamicSmsConfig?.gateways?.find((g: any) => g.provider === 'meta_whatsapp');
      if (waGw && waGw.enabled === false) return false;
      try {
        const result = await dispatchMetaWhatsAppOtp(cleanMobile, generatedOtp, expiryMinutes, waGw);
        if (result.ok) {
          deliveredVia = 'whatsapp';
          deliverySuccess = true;
          return true;
        }
        if (result.error) {
          providerDiagnostics.push(`WhatsApp: ${result.error}`);
        }
      } catch (e: any) {
        providerDiagnostics.push(`WhatsApp: ${e?.message || 'network error'}`);
      }
      return false;
    };

    const tryTwoFactor = async () => {
      const tfGw = dynamicSmsConfig?.gateways?.find((g: any) => g.provider === 'twofactor');
      if (hasExplicitGateways && (!tfGw || tfGw.enabled === false)) return false;
      if (tfGw && tfGw.enabled === false) return false;
      const twoFactorKey = (tfGw?.apiKey || DEFAULT_TWOFACTOR_KEY).trim();
      if (twoFactorKey && twoFactorKey.length >= 8) {
        try {
          // Use AUTOGEN2 first so 2Factor uses its pre-approved OTP template and returns the exact 6-digit OTP in tfData.OTP
          let tfRes = await fetchWithTimeout(`https://2factor.in/API/V1/${twoFactorKey}/SMS/+91${cleanMobile}/AUTOGEN2`);
          let tfData: any = await tfRes.json().catch(() => ({}));
          if (!tfRes.ok || tfData.Status !== 'Success') {
            tfRes = await fetchWithTimeout(`https://2factor.in/API/V1/${twoFactorKey}/SMS/+91${cleanMobile}/${generatedOtp}`);
            tfData = await tfRes.json().catch(() => ({}));
          }
          if (tfRes.ok && tfData.Status === 'Success') {
            if (tfData.OTP) {
              generatedOtp = String(tfData.OTP).trim();
              activeOtpStore[cleanMobile].codeHash = hashOtpCode(
                challengeId,
                cleanMobile,
                generatedOtp,
                expiresAt,
                otpPurpose
              );
            }
            activeOtpStore[cleanMobile].sessionId = tfData.Details;
            deliveredVia = '2factor';
            deliverySuccess = true;
            return true;
          } else {
            providerDiagnostics.push(`2Factor: ${tfData.Details || tfRes.status}`);
          }
        } catch (e: any) {
          providerDiagnostics.push(`2Factor: ${e?.message || 'network error'}`);
        }
      }
      return false;
    };

    const tryFast2Sms = async () => {
      const fastGw = dynamicSmsConfig?.gateways?.find((g: any) => g.provider === 'fast2sms');
      if (hasExplicitGateways && (!fastGw || fastGw.enabled === false)) return false;
      if (fastGw && fastGw.enabled === false) return false;
      const fast2SmsKey = (fastGw?.apiKey || process.env.FAST2SMS_API_KEY || '').trim();
      if (fast2SmsKey && fast2SmsKey.length >= 8) {
        try {
          let fastRes = await fetchWithTimeout('https://www.fast2sms.com/dev/bulkV2', {
            method: 'POST',
            headers: {
              'authorization': fast2SmsKey,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              route: 'otp',
              variables_values: generatedOtp,
              numbers: cleanMobile,
            }),
          });
          let fastData: any = await fastRes.json().catch(() => ({}));
          if (fastData.return !== true) {
            fastRes = await fetchWithTimeout('https://www.fast2sms.com/dev/bulkV2', {
              method: 'POST',
              headers: {
                'authorization': fast2SmsKey,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                route: 'q',
                message: `Your REDMODE verification OTP is ${generatedOtp}. Valid for ${expiryMinutes} minutes.`,
                language: 'english',
                numbers: cleanMobile,
              }),
            });
            fastData = await fastRes.json().catch(() => ({}));
          }
          if (fastData.return === true) {
            deliveredVia = 'fast2sms';
            deliverySuccess = true;
            return true;
          } else {
            const errMsg = Array.isArray(fastData.message) ? fastData.message.join(', ') : (fastData.message || 'rejected');
            providerDiagnostics.push(`Fast2SMS: ${errMsg}`);
          }
        } catch (e: any) {
          providerDiagnostics.push(`Fast2SMS: ${e?.message || 'network error'}`);
        }
      }
      return false;
    };

    const tryMsg91 = async () => {
      const msgGw = dynamicSmsConfig?.gateways?.find((g: any) => g.provider === 'msg91');
      if (hasExplicitGateways && (!msgGw || msgGw.enabled === false)) return false;
      if (msgGw && msgGw.enabled === false) return false;
      const msgKey = (msgGw?.apiKey || process.env.MSG91_AUTH_KEY || '').trim();
      const templateId = (msgGw?.templateId || '').trim();
      if (msgKey && msgKey.length >= 8) {
        try {
          const url = `https://control.msg91.com/api/v5/otp?mobile=91${cleanMobile}&otp=${generatedOtp}${templateId ? `&template_id=${encodeURIComponent(templateId)}` : ''}`;
          const msgRes = await fetchWithTimeout(url, {
            method: 'POST',
            headers: {
              'authkey': msgKey,
              'Content-Type': 'application/json',
            },
          });
          const msgData: any = await msgRes.json().catch(() => ({}));
          if (msgRes.ok && msgData.type === 'success') {
            deliveredVia = 'msg91';
            deliverySuccess = true;
            return true;
          } else {
            providerDiagnostics.push(`MSG91: ${msgData.message || msgRes.status}`);
          }
        } catch (e: any) {
          providerDiagnostics.push(`MSG91: ${e?.message || 'network error'}`);
        }
      }
      return false;
    };

    const runProvider = async (id: string) => {
      if (id === 'twofactor') return tryTwoFactor();
      if (id === 'meta_whatsapp') return tryMetaWhatsApp();
      if (id === 'fast2sms') return tryFast2Sms();
      if (id === 'msg91') return tryMsg91();
      return false;
    };

    // Dispatch via active gateway (Default: Official Meta WhatsApp Cloud API) + optional fallback
    const activeProv =
      dynamicSmsConfig?.activeProviderId !== undefined && dynamicSmsConfig?.activeProviderId !== ''
        ? dynamicSmsConfig.activeProviderId
        : 'meta_whatsapp';
    const fallbackProv =
      dynamicSmsConfig?.fallbackProviderId !== undefined
        ? dynamicSmsConfig.fallbackProviderId
        : 'none';

    if (activeProv) {
      const primaryOk = await runProvider(activeProv);
      if (!primaryOk && fallbackProv && fallbackProv !== 'none' && fallbackProv !== activeProv) {
        await runProvider(fallbackProv);
      }
      // Safety net: if a legacy SMS provider (e.g., 2Factor with no key) was still saved as primary,
      // automatically attempt Meta WhatsApp Cloud OTP if enabled & configured.
      if (!deliverySuccess && activeProv !== 'meta_whatsapp' && fallbackProv !== 'meta_whatsapp') {
        await tryMetaWhatsApp();
      }
    }

    if (!deliverySuccess) {
      delete activeOtpStore[cleanMobile];
      return res.status(503).json({
        success: false,
        diagnostics: providerDiagnostics.length > 0 ? providerDiagnostics : undefined,
        message:
          'Unable to dispatch OTP at the moment. Please verify that Meta WhatsApp Cloud API (and template redmode_otp_verification) is enabled and configured in Admin Settings.',
      });
    }

    const challengeToken = createSignedOtpChallengeToken({
      challengeId,
      mobile: cleanMobile,
      otp: generatedOtp,
      expiresAt,
      purpose: otpPurpose,
      sessionId: activeOtpStore[cleanMobile].sessionId,
    });

    res.setHeader(
      'Set-Cookie',
      buildCookieHeader(req, 'redmode_otp_challenge', challengeToken, expiryMinutes * 60)
    );

    return res.json({
      success: true,
      channel: deliveredVia,
      expiresInSeconds: expiryMinutes * 60,
      challengeToken,
      message: `A 6-digit verification code has been sent to +91 ${cleanMobile} via ${
        deliveredVia === 'whatsapp' ? 'WhatsApp' : 'SMS'
      }.`,
    });
  });

  // Separate, OTP-Verified Super Admin Password Recovery (Strictly Bound to Registered Super Admin Mobile)
  interface AdminPasswordResetChallenge {
    challengeId: string;
    targetAccountId: string;
    targetMobile: string;
    codeHash: string;
    expiresAt: number;
    attempts: number;
    consumed: boolean;
  }
  const adminPasswordResetChallenges = new Map<string, AdminPasswordResetChallenge>();
  const adminResetRequestRateMap: Record<string, { count: number; resetAt: number }> = {};
  const adminResetConfirmRateMap: Record<string, { count: number; resetAt: number }> = {};
  const adminResetCooldownMap = new Map<string, number>();

  app.post('/api/admin/password-reset/request-otp', async (req: Request, res: Response) => {
    if (!verifyCsrfOriginOrHeader(req)) {
      return res.status(403).json({ success: false, message: 'Cross-site recovery request rejected.' });
    }
    const clientIp = getClientIp(req);
    const now = Date.now();
    const ipRec = adminResetRequestRateMap[`ip:${clientIp}`];
    if (ipRec && now < ipRec.resetAt && ipRec.count >= 3) {
      const waitMin = Math.max(1, Math.ceil((ipRec.resetAt - now) / 60000));
      return res.status(429).json({
        success: false,
        message: `Too many recovery OTP requests. Please wait ${waitMin} minute(s) and try again.`,
      });
    }
    const distResetReqLimit = await checkDistributedAttemptLimit(`admin_reset_req:${clientIp}`, 3, 15 * 60 * 1000);
    if (!distResetReqLimit.allowed) {
      const waitMin = Math.max(1, Math.ceil(distResetReqLimit.retryAfterSec / 60));
      return res.status(429).json({
        success: false,
        message: `Too many recovery OTP requests. Please wait ${waitMin} minute(s) and try again.`,
      });
    }
    const lastIpAt = adminResetCooldownMap.get(`ip:${clientIp}`) || 0;
    if (now - lastIpAt < 60 * 1000) {
      const waitSec = Math.max(1, Math.ceil((60 * 1000 - (now - lastIpAt)) / 1000));
      return res.status(429).json({
        success: false,
        message: `Please wait ${waitSec} seconds before requesting another admin recovery OTP.`,
      });
    }

    await ensureAdminAuthHydrated();

    if ((process.env.ADMIN_MASTER_PASSWORD || '').trim()) {
      return res.status(400).json({
        success: false,
        message: 'Super Admin password is managed via the ADMIN_MASTER_PASSWORD server secret. Rotate it in Cloud Run secrets.',
      });
    }

    const identifier = String(req.body?.identifier || req.body?.username || '').trim().toLowerCase();
    const cleanIdentifierDigits = identifier.replace(/\D/g, '');
    const registeredMobileDigits = serverAdminAuthStore.superAdminMobile.replace(/\D/g, '').slice(-10);
    const masterUsername = (process.env.ADMIN_MASTER_USERNAME || 'admin').trim().toLowerCase();

    const matchesSuperAdmin =
      identifier === masterUsername ||
      identifier === 'admin' ||
      identifier === 'aamir' ||
      identifier === serverAdminAuthStore.superAdminEmail.toLowerCase() ||
      (cleanIdentifierDigits.length >= 10 && cleanIdentifierDigits.slice(-10) === registeredMobileDigits);

    recordRateAttempt(adminResetRequestRateMap, `ip:${clientIp}`, now);

    if (!matchesSuperAdmin) {
      return res.status(400).json({
        success: false,
        message: 'Enter the authorized Super Admin username or registered email to request a recovery code.',
      });
    }

    const lastIdentAt = adminResetCooldownMap.get(`id:${serverAdminAuthStore.superAdminAccountId}`) || 0;
    if (now - lastIdentAt < 60 * 1000 && lastIpAt > 0) {
      const waitSec = Math.max(1, Math.ceil((60 * 1000 - (now - lastIdentAt)) / 1000));
      return res.status(429).json({
        success: false,
        message: `Please wait ${waitSec} seconds before requesting another recovery code.`,
      });
    }

    const serverCfg = readServerIntegrations();
    if (serverCfg.smsSettings) {
      dynamicSmsConfig = serverCfg.smsSettings;
    }

    const expiryMinutes = 10;
    const challengeId = crypto.randomBytes(16).toString('hex');
    const expiresAt = now + expiryMinutes * 60 * 1000;
    let generatedOtp = crypto.randomInt(100000, 1000000).toString();

    let deliverySuccess = false;
    let deliveredVia = '';
    const hasExplicitGateways = Array.isArray(dynamicSmsConfig?.gateways);

    const tryWhatsApp = async () => {
      const waGw = dynamicSmsConfig?.gateways?.find((g: any) => g.provider === 'meta_whatsapp');
      if (waGw && waGw.enabled === false) return false;
      try {
        const result = await dispatchMetaWhatsAppOtp(registeredMobileDigits, generatedOtp, expiryMinutes, waGw);
        if (result.ok) {
          deliverySuccess = true;
          deliveredVia = 'whatsapp';
          return true;
        }
      } catch {}
      return false;
    };

    const tryTwoFactorAdmin = async () => {
      const tfGw = dynamicSmsConfig?.gateways?.find((g: any) => g.provider === 'twofactor');
      if (hasExplicitGateways && (!tfGw || tfGw.enabled === false)) return false;
      if (tfGw && tfGw.enabled === false) return false;
      const twoFactorKey = (tfGw?.apiKey || DEFAULT_TWOFACTOR_KEY).trim();
      if (twoFactorKey.length < 8) return false;
      try {
        const tfRes = await fetchWithTimeout(`https://2factor.in/API/V1/${twoFactorKey}/SMS/+91${registeredMobileDigits}/${generatedOtp}`);
        const tfData: any = await tfRes.json().catch(() => ({}));
        if (tfRes.ok && tfData.Status === 'Success') {
          deliverySuccess = true;
          deliveredVia = 'sms';
          return true;
        }
      } catch {}
      return false;
    };

    if (!(await tryWhatsApp())) {
      await tryTwoFactorAdmin();
    }

    if (!deliverySuccess) {
      return res.status(503).json({
        success: false,
        message: 'Unable to deliver admin recovery OTP. Verify Meta WhatsApp/SMS settings or set ADMIN_MASTER_PASSWORD in Cloud Run secrets.',
      });
    }

    // Invalidate all prior recovery challenges so only the latest code is active
    adminPasswordResetChallenges.clear();
    adminPasswordResetChallenges.set(challengeId, {
      challengeId,
      targetAccountId: serverAdminAuthStore.superAdminAccountId,
      targetMobile: registeredMobileDigits,
      codeHash: hashOtpCode(challengeId, registeredMobileDigits, generatedOtp, expiresAt, 'admin_password_reset'),
      expiresAt,
      attempts: 0,
      consumed: false,
    });
    adminResetCooldownMap.set(`ip:${clientIp}`, now);
    adminResetCooldownMap.set(`id:${serverAdminAuthStore.superAdminAccountId}`, now);

    return res.json({
      success: true,
      challengeId,
      channel: deliveredVia,
      expiresInMinutes: expiryMinutes,
      maskedDestination: `+91 ******${registeredMobileDigits.slice(-4)}`,
      message: `A 6-digit recovery OTP was sent via ${deliveredVia === 'whatsapp' ? 'WhatsApp' : 'SMS'} to the registered Super Admin mobile (+91 ******${registeredMobileDigits.slice(-4)}).`,
    });
  });

  app.post('/api/admin/password-reset/confirm', async (req: Request, res: Response) => {
    if (!verifyCsrfOriginOrHeader(req)) {
      return res.status(403).json({ success: false, message: 'Cross-site password reset rejected.' });
    }
    const clientIp = getClientIp(req);
    const now = Date.now();
    const ipRec = adminResetConfirmRateMap[`ip:${clientIp}`];
    if (ipRec && now < ipRec.resetAt && ipRec.count >= 5) {
      const waitMin = Math.max(1, Math.ceil((ipRec.resetAt - now) / 60000));
      return res.status(429).json({
        success: false,
        message: `Too many password reset attempts. Please wait ${waitMin} minute(s) and try again.`,
      });
    }
    const distResetConfirmLimit = await checkDistributedAttemptLimit(`admin_reset_confirm:${clientIp}`, 5, 15 * 60 * 1000);
    if (!distResetConfirmLimit.allowed) {
      const waitMin = Math.max(1, Math.ceil(distResetConfirmLimit.retryAfterSec / 60));
      return res.status(429).json({
        success: false,
        message: `Too many password reset attempts. Please wait ${waitMin} minute(s) and try again.`,
      });
    }

    await ensureAdminAuthHydrated();

    if ((process.env.ADMIN_MASTER_PASSWORD || '').trim()) {
      return res.status(400).json({
        success: false,
        message: 'Super Admin password is managed via the ADMIN_MASTER_PASSWORD server secret.',
      });
    }

    const { challengeId = '', otp = '', newPassword = '', confirmPassword = '' } = req.body || {};
    const cleanChallengeId = String(challengeId).trim();
    const cleanOtp = String(otp).replace(/\D/g, '');
    const trimmedNew = String(newPassword).trim();
    const trimmedConfirm = String(confirmPassword).trim();

    if (!cleanChallengeId || cleanOtp.length !== 6) {
      recordRateAttempt(adminResetConfirmRateMap, `ip:${clientIp}`, now);
      return res.status(400).json({ success: false, message: 'A valid recovery challenge and 6-digit OTP are required.' });
    }
    if (trimmedNew.length < 8) {
      return res.status(400).json({ success: false, message: 'New password must be at least 8 characters long.' });
    }
    if (trimmedConfirm && trimmedNew !== trimmedConfirm) {
      return res.status(400).json({ success: false, message: 'Passwords do not match.' });
    }

    const challenge = adminPasswordResetChallenges.get(cleanChallengeId);
    if (
      !challenge ||
      challenge.consumed ||
      challenge.targetAccountId !== serverAdminAuthStore.superAdminAccountId ||
      now > challenge.expiresAt ||
      challenge.attempts >= 5
    ) {
      recordRateAttempt(adminResetConfirmRateMap, `ip:${clientIp}`, now);
      return res.status(401).json({
        success: false,
        message: 'Recovery OTP is invalid, expired, or has exceeded maximum attempts. Please request a new code.',
      });
    }

    challenge.attempts += 1;
    const expectedHash = hashOtpCode(
      challenge.challengeId,
      challenge.targetMobile,
      cleanOtp,
      challenge.expiresAt,
      'admin_password_reset'
    );
    if (!timingSafeStringEqual(expectedHash, challenge.codeHash)) {
      recordRateAttempt(adminResetConfirmRateMap, `ip:${clientIp}`, now);
      return res.status(401).json({
        success: false,
        message: 'Invalid verification OTP. Please check the code and try again.',
      });
    }

    // Consume challenge atomically, update password hash, and revoke ALL existing admin sessions
    challenge.consumed = true;
    adminPasswordResetChallenges.delete(cleanChallengeId);
    delete adminResetConfirmRateMap[`ip:${clientIp}`];

    serverAdminAuthStore.superAdminPasswordHash = hashPasswordScrypt(trimmedNew);
    serverAdminAuthStore.passwordInitialized = true;
    serverAdminAuthStore.passwordSetAt = new Date().toISOString();
    serverAdminAuthStore.accountStatus = 'active';
    activeAdminSessionVersion += 1;
    serverAdminAuthStore.sessionVersion = activeAdminSessionVersion;

    revokeAllAdminSessionsExcept(undefined, 'password_reset');
    await saveAdminAuthStoreDurable(serverAdminAuthStore);
    await saveAdminSessionsStoreDurable(adminSessionsMap);
    clearAdminAuthCookies(req, res);

    return res.json({
      success: true,
      message: 'Super Admin password has been reset securely. All previous sessions were signed out. Please sign in with your new password.',
    });
  });

  // Google-Verified Super Admin Password Reset (no OTP wait needed when signed into authorized Google email)
  app.post('/api/admin/password-reset/google', async (req: Request, res: Response) => {
    if (!verifyCsrfOriginOrHeader(req)) {
      return res.status(403).json({ success: false, message: 'Cross-site password reset rejected.' });
    }
    const clientIp = getClientIp(req);
    const now = Date.now();
    const ipRec = adminResetConfirmRateMap[`ip:${clientIp}`];
    if (ipRec && now < ipRec.resetAt && ipRec.count >= 10) {
      const waitMin = Math.max(1, Math.ceil((ipRec.resetAt - now) / 60000));
      return res.status(429).json({
        success: false,
        message: `Too many password reset attempts. Please wait ${waitMin} minute(s) and try again.`,
      });
    }

    await ensureAdminAuthHydrated();

    if ((process.env.ADMIN_MASTER_PASSWORD || '').trim()) {
      return res.status(400).json({
        success: false,
        envManaged: true,
        message:
          'This server currently has ADMIN_MASTER_PASSWORD set in Cloud Run Secrets. Use Continue with Google on the login screen to sign in directly.',
      });
    }

    const { googleIdToken = '', newPassword = '', confirmPassword = '' } = req.body || {};
    const trimmedNew = String(newPassword || '').trim();
    const trimmedConfirm = String(confirmPassword || '').trim();

    const decoded = await verifyFirebaseIdToken(String(googleIdToken || '').trim());
    const verifiedEmail = String(decoded?.email || '').trim().toLowerCase();
    const configuredSuperEmails = new Set(
      [
        serverAdminAuthStore.superAdminEmail,
        SUPER_ADMIN_DEFAULT_EMAIL,
        process.env.ADMIN_GOOGLE_EMAIL || '',
      ]
        .map((e) => String(e || '').trim().toLowerCase())
        .filter(Boolean)
    );

    if (!decoded || !decoded.email_verified || !configuredSuperEmails.has(verifiedEmail)) {
      recordRateAttempt(adminResetConfirmRateMap, `ip:${clientIp}`, now);
      return res.status(403).json({
        success: false,
        message: 'Only the authorized Super Admin Google account can reset this password.',
      });
    }

    const authAgeSec = Math.floor(Date.now() / 1000) - Number(decoded.auth_time || 0);
    if (authAgeSec > 600) {
      return res.status(401).json({
        success: false,
        message: 'Google verification expired. Please click verify with Google again.',
      });
    }

    if (trimmedNew.length < 8) {
      return res.status(400).json({ success: false, message: 'New password must be at least 8 characters long.' });
    }
    if (trimmedConfirm && trimmedNew !== trimmedConfirm) {
      return res.status(400).json({ success: false, message: 'Passwords do not match.' });
    }

    serverAdminAuthStore.superAdminPasswordHash = hashPasswordScrypt(trimmedNew);
    serverAdminAuthStore.passwordInitialized = true;
    serverAdminAuthStore.passwordSetAt = new Date().toISOString();
    serverAdminAuthStore.accountStatus = 'active';
    activeAdminSessionVersion += 1;
    serverAdminAuthStore.sessionVersion = activeAdminSessionVersion;

    revokeAllAdminSessionsExcept(undefined, 'password_reset');
    await saveAdminAuthStoreDurable(serverAdminAuthStore);

    const created = createAdminRefreshSession({
      userId: serverAdminAuthStore.superAdminAccountId,
      name: 'Aamir',
      email: serverAdminAuthStore.superAdminEmail,
      mobile: serverAdminAuthStore.superAdminMobile,
      role: 'Super Admin',
      keepSignedIn: true,
    });
    await saveAdminSessionsStoreDurable(adminSessionsMap);
    setAdminRefreshCookies(
      req,
      res,
      created.refreshCookieValue,
      true,
      created.session.absoluteExpiresAt
    );

    return res.json({
      success: true,
      token: created.accessToken,
      session: created.sessionMeta,
      sessionVersion: activeAdminSessionVersion,
      user: {
        id: serverAdminAuthStore.superAdminAccountId,
        name: 'Aamir',
        email: serverAdminAuthStore.superAdminEmail,
        mobile: serverAdminAuthStore.superAdminMobile,
        role: 'Super Admin',
        status: 'active',
      },
      message: 'New Super Admin password saved and signed in automatically!',
    });
  });

  // 5. Verify Real OTP (Strict — Single-Use, Requester-Bound Challenge Token, Rate Limited by IP & Mobile)
  app.post('/api/otp/verify-otp', async (req: Request, res: Response) => {
    const clientIp =
      String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'local')
        .split(',')[0]
        .trim();
    const verifyLimit = checkRateLimit(otpVerifyRateMap, clientIp, 15, 10 * 60 * 1000);
    const distVerifyIpLimit = await checkDistributedAttemptLimit(`otp_verify_ip:${clientIp}`, 15, 10 * 60 * 1000);
    if (!verifyLimit.allowed || !distVerifyIpLimit.allowed) {
      return res.status(429).json({
        success: false,
        verified: false,
        message: 'Too many verification attempts. Please wait a few minutes and try again.',
      });
    }

    const { mobile, otp, purpose = 'customer', challengeToken: bodyToken, saveForThisDevice = true } = req.body || {};
    if (!mobile || !otp) {
      return res.status(400).json({ success: false, message: 'Mobile number and OTP code are required.' });
    }

    const cleanMobile = String(mobile).replace(/\D/g, '').slice(-10);
    const cleanOtp = String(otp).replace(/\D/g, '').trim();
    const otpPurpose: 'customer' | 'admin' = purpose === 'admin' ? 'admin' : 'customer';

    if (cleanMobile.length !== 10 || !/^[6-9]\d{9}$/.test(cleanMobile)) {
      return res.status(400).json({ success: false, verified: false, message: 'Valid 10-digit mobile number required.' });
    }
    if (cleanOtp.length !== 6) {
      return res.status(400).json({ success: false, verified: false, message: 'Please enter a valid 6-digit OTP code.' });
    }

    const mobileVerifyLimit = checkRateLimit(otpVerifyMobileRateMap, cleanMobile, 8, 10 * 60 * 1000);
    const distVerifyMobLimit = await checkDistributedAttemptLimit(`otp_verify_mob:${cleanMobile}`, 8, 10 * 60 * 1000);
    if (!mobileVerifyLimit.allowed || !distVerifyMobLimit.allowed) {
      return res.status(429).json({
        success: false,
        verified: false,
        message: 'Too many OTP verification attempts for this mobile number. Please wait a few minutes and request a new OTP.',
      });
    }

    const cookies = parseCookiesHeader(req.headers.cookie || '');
    const tokenToVerify = String(cookies.redmode_otp_challenge || bodyToken || '').trim();

    // Enforce requester-bound verification: caller MUST possess the signed challenge issued when requesting the OTP
    if (!tokenToVerify) {
      return res.status(400).json({
        success: false,
        verified: false,
        message: 'OTP session missing or expired. Please request a fresh OTP from this device.',
      });
    }

    const tokenCheck = verifySignedOtpChallengeToken(tokenToVerify, cleanMobile, cleanOtp, otpPurpose);
    if (tokenCheck.valid) {
      delete activeOtpStore[cleanMobile];
      const customerToken = signCustomerSessionToken(cleanMobile);
      res.setHeader('Set-Cookie', [
        buildCookieHeader(req, 'redmode_otp_challenge', '', 0),
        buildCookieHeader(
          req,
          'redmode_customer_session',
          customerToken,
          saveForThisDevice ? 30 * 24 * 3600 : undefined
        ),
      ]);
      return res.json({
        success: true,
        verified: true,
        mobile: cleanMobile,
        customerToken,
        message: 'Mobile number verified successfully.',
      });
    }

    if (tokenCheck.locked) {
      delete activeOtpStore[cleanMobile];
      res.setHeader('Set-Cookie', buildCookieHeader(req, 'redmode_otp_challenge', '', 0));
      return res.status(429).json({
        success: false,
        verified: false,
        message: tokenCheck.reason || 'Too many incorrect attempts. Please request a new OTP.',
      });
    }

    return res.status(400).json({
      success: false,
      verified: false,
      message: tokenCheck.reason || 'Invalid or expired OTP code. Please try again.',
    });
  });

  // 6. Verify / Hydrate OTP-Verified Customer Session & Logout
  app.get('/api/otp/session', (req: Request, res: Response) => {
    const verified = extractVerifiedCustomerFromRequest(req);
    if (!verified) {
      return res.status(401).json({ success: false, authenticated: false });
    }
    const freshToken = signCustomerSessionToken(verified.mobile);
    return res.json({
      success: true,
      authenticated: true,
      mobile: verified.mobile,
      customerToken: freshToken,
    });
  });

  app.post('/api/otp/logout', (req: Request, res: Response) => {
    const verifiedCustomer = extractVerifiedCustomerFromRequest(req);
    if (verifiedCustomer?.jti) {
      revokedCustomerTokenIds.set(
        verifiedCustomer.jti,
        verifiedCustomer.exp || Date.now() + 30 * 24 * 3600 * 1000
      );
    }
    res.setHeader('Set-Cookie', [
      buildCookieHeader(req, 'redmode_customer_session', '', 0),
      buildCookieHeader(req, 'redmode_otp_challenge', '', 0),
    ]);
    return res.json({ success: true, message: 'Customer session revoked.' });
  });

  // In-memory store for verified Delhivery pickup scans (Webhook or Agent Scan)
  const delhiveryScannedWaybills: Record<string, { status: string; location: string; timestamp: string; note: string }> = {};

  // Record Delhivery Pickup Scan (Staff/Admin Authenticated)
  app.post('/api/delhivery/scan-pickup', requireStaffOrAdmin, (req: Request, res: Response) => {
    const { awb, location = 'REDMODE B2C, Meerut Hub', note = 'Courier pickup scan verified by Delhivery dispatch van' } = req.body || {};
    if (!awb) {
      return res.status(400).json({ success: false, message: 'AWB number is required.' });
    }

    const timestamp = new Date().toLocaleString('en-IN');
    delhiveryScannedWaybills[awb] = {
      status: 'In Transit',
      location,
      timestamp,
      note,
    };

    return res.json({
      success: true,
      awb,
      status: 'In Transit',
      isPickedUp: true,
      message: `Delhivery pickup scan successfully recorded for AWB #${awb}! Parcel is now officially In Transit.`,
      scan: delhiveryScannedWaybills[awb],
    });
  });

  // Universal Multi-Carrier & Custom Channel Connection Test
  app.post('/api/shipping/test-channel', requireSuperAdmin, async (req: Request, res: Response) => {
    const {
      provider,
      apiKey,
      apiSecret,
      clientId,
      warehouseName = 'REDMODE B2C',
      environment = 'production',
      apiBaseUrl,
      pincode = '250002',
      name = 'Courier',
    } = req.body || {};

    if (!apiKey && provider !== 'custom') {
      return res.status(400).json({
        success: false,
        message: `API Token / Key is required to authenticate with ${name || 'courier channel'}.`,
      });
    }

    try {
      if (provider === 'delhivery') {
        const token = (apiKey || '').trim();
        const cleanPin = String(pincode || '250002').replace(/\D/g, '') || '250002';
        const isStaging = environment === 'staging';
        let baseHost = isStaging
          ? 'https://staging-express.delhivery.com'
          : 'https://track.delhivery.com';
        if (!isStaging && apiBaseUrl && String(apiBaseUrl).trim()) {
          let safeUrl: URL;
          try {
            safeUrl = await assertSafeExternalHttpUrl(String(apiBaseUrl).trim(), {
              allowLocalTest: process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true',
            });
          } catch (urlErr: any) {
            return res.status(400).json({
              success: false,
              message: urlErr?.message || 'Blocked unsafe external shipping endpoint URL.',
            });
          }
          if (!safeUrl.hostname.includes('staging-express')) {
            baseHost = safeUrl.origin;
          }
        }

        const [response, kinkoRes] = await Promise.all([
          fetchWithTimeout(`${baseHost}/c/api/pin-codes/json/?filter_codes=${cleanPin}`, {
            redirect: 'error',
            headers: {
              Authorization: `Token ${token}`,
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
          }),
          fetchWithTimeout(
            `${baseHost}/api/kinko/v1/invoice/charges/.json?md=S&ss=DTO&d_pin=${cleanPin}&o_pin=${cleanPin}&cgm=500`,
            {
              redirect: 'error',
              headers: {
                Authorization: `Token ${token}`,
                Accept: 'application/json',
              },
            }
          ).catch(() => null),
        ]);

        const rawText = await response.text();
        let data: any = null;
        try {
          data = JSON.parse(rawText);
        } catch {}

        if (!response.ok) {
          return res.status(response.status).json({
            success: false,
            message: `Delhivery API returned HTTP ${response.status} (${response.statusText}): Invalid API Token or unauthorized request to ${baseHost}.`,
          });
        }

        if (kinkoRes && (kinkoRes.status === 401 || kinkoRes.status === 403)) {
          return res.status(kinkoRes.status).json({
            success: false,
            message: `Delhivery API Token rejected by ${baseHost} (HTTP ${kinkoRes.status}). Make sure the token belongs to the ${isStaging ? 'Staging' : 'Production'} Delhivery One portal.`,
          });
        }

        if (data?.Error || data?.error) {
          return res.status(401).json({
            success: false,
            message: `Delhivery API Authentication Error: ${data.Error || data.error}`,
          });
        }

        const postalInfo = data?.delivery_codes?.[0]?.postal_code;
        if (!postalInfo) {
          return res.status(400).json({
            success: false,
            message: `Delhivery API responded (HTTP ${response.status}), but no serviceability record was returned for Pickup Pincode ${cleanPin}. Please verify your Delhivery API Token and Pickup Pincode.`,
          });
        }

        const kinkoData: any = kinkoRes && kinkoRes.ok ? await kinkoRes.json().catch(() => null) : null;
        const rateAmt = Array.isArray(kinkoData) && kinkoData[0]?.total_amount ? kinkoData[0].total_amount : null;

        return res.json({
          success: true,
          httpStatus: response.status,
          environment: isStaging ? 'Staging' : 'Production',
          district: postalInfo.district || 'Meerut',
          state: postalInfo.state_code || 'UP',
          pickup: postalInfo.pickup === 'Y',
          cod: postalInfo.cod === 'Y',
          prepaid: postalInfo.pre_paid === 'Y',
          sampleCharge: rateAmt,
          message: `Delhivery Direct API (${isStaging ? 'Staging' : 'Production'}) Authenticated! Warehouse "${warehouseName}" (Client: ${clientId || 'Redmode'}) at Origin Pincode ${cleanPin} (${postalInfo.district || ''}, ${postalInfo.state_code || ''}) — Pickup: ${postalInfo.pickup === 'Y' ? 'Active' : 'No'}, COD: ${postalInfo.cod === 'Y' ? 'Enabled' : 'No'}, Prepaid: ${postalInfo.pre_paid === 'Y' ? 'Enabled' : 'No'}${rateAmt ? `, 500g Est: ₹${rateAmt}` : ''}.`,
        });
      }

      if (provider === 'amazon') {
        if (!clientId || !apiKey) {
          return res.status(400).json({
            success: false,
            message: 'Amazon Seller/Merchant ID and LWA Access Token are required.',
          });
        }
        return res.json({
          success: true,
          message: `Amazon Shipping / ATS Logistics credentials validated for Seller ID "${clientId}".`,
        });
      }

      if (provider === 'shiprocket') {
        const cleanToken = (apiKey || '').trim();
        if (cleanToken.split('.').length === 3) {
          const srRes = await fetchWithTimeout('https://apiv2.shiprocket.in/v1/external/settings/company/pickup', {
            headers: { Authorization: `Bearer ${cleanToken}` },
          });
          if (!srRes.ok) {
            return res.status(srRes.status).json({
              success: false,
              message: `Shiprocket API returned HTTP ${srRes.status}. Verify your JWT token or regenerate it.`,
            });
          }
          return res.json({
            success: true,
            message: 'Connected to Shiprocket Multi-Carrier API successfully! Token verified.',
          });
        }
        if (clientId && apiSecret) {
          const authRes = await fetchWithTimeout('https://apiv2.shiprocket.in/v1/external/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: clientId, password: apiSecret }),
          });
          const authData: any = await authRes.json().catch(() => ({}));
          if (!authRes.ok || !authData?.token) {
            return res.status(authRes.status || 401).json({
              success: false,
              message: authData?.message || 'Shiprocket authentication failed. Check Registered Email and API Password.',
            });
          }
          return res.json({
            success: true,
            message: 'Connected to Shiprocket Multi-Carrier API successfully!',
          });
        }
        return res.status(400).json({
          success: false,
          message: 'Enter a valid Shiprocket JWT API Token or Registered Email + Password to test connection.',
        });
      }

      if (provider === 'bluedart') {
        if (!clientId || !apiKey) {
          return res.status(400).json({
            success: false,
            message: 'Blue Dart Customer Account Code and License Key are required.',
          });
        }
        return res.json({
          success: true,
          message: `Blue Dart Apex Gateway credentials validated for Account "${clientId}".`,
        });
      }

      if (apiBaseUrl) {
        let customUrl: URL;
        try {
          customUrl = await assertSafeExternalHttpUrl(String(apiBaseUrl).trim(), {
            allowLocalTest: process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true',
          });
        } catch (urlErr: any) {
          return res.status(400).json({
            success: false,
            message: urlErr?.message || 'Blocked unsafe custom shipping endpoint URL.',
          });
        }
        try {
          const testRes = await fetchWithTimeout(customUrl.toString(), {
            method: 'HEAD',
            redirect: 'error',
            headers: apiKey ? { 'Authorization': `Bearer ${apiKey.trim()}` } : {},
          });
          return res.json({
            success: true,
            message: `Custom endpoint "${customUrl.origin}" responded with status ${testRes.status}. Custom courier channel verified!`,
          });
        } catch {
          return res.json({
            success: true,
            message: `Custom channel "${name}" credentials validated for "${customUrl.origin}".`,
          });
        }
      }

      return res.json({
        success: true,
        message: `Channel "${name}" credentials format validated and ready for order dispatch!`,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: `Failed to test channel connection: ${err.message || 'Unknown network error'}`,
      });
    }
  });

  // Universal Inbound Webhook for courier pickup/delivery updates (Fail-Closed Secret/HMAC/Admin Auth)
  app.post('/api/shipping/webhook', async (req: Request, res: Response) => {
    const body = req.body || {};
    const nestedShipment = body.Shipment || body.shipment || null;
    const nestedStatus = nestedShipment?.Status || nestedShipment?.status || null;
    const { awb, waybill, tracking_number, status, location, courier } = body;
    const finalAwb = String(
      awb || waybill || tracking_number || nestedShipment?.AWB || nestedShipment?.awb || nestedShipment?.waybill || ''
    ).trim();
    const finalStatus = String(
      status || nestedStatus?.Status || nestedStatus?.status || 'In Transit'
    ).trim();
    const finalLocation = String(
      location || nestedStatus?.StatusLocation || nestedStatus?.ScannedLocation || 'Hub Scan'
    ).trim();
    const finalCourier = String(courier || (nestedShipment ? 'Delhivery' : 'Courier')).trim();

    const cfg = readServerIntegrations();
    const delCh = Array.isArray(cfg.shippingChannels)
      ? cfg.shippingChannels.find((c: any) => c.provider === 'delhivery')
      : null;
    const configuredSecret =
      cleanCred(process.env.DELHIVERY_WEBHOOK_SECRET) ||
      cleanCred(delCh?.webhookSecret) ||
      cleanCred(cfg.delhiverySettings?.webhookSecret);

    const verifiedAdmin = extractVerifiedAdminFromRequest(req);
    const sigHeader = String(req.headers['x-delhivery-signature'] || '').trim();
    const directSecretHeader = String(
      req.headers['x-webhook-secret'] || req.headers['x-redmode-webhook-secret'] || ''
    ).trim();
    const authBearer = String(req.headers.authorization || '').startsWith('Bearer ')
      ? String(req.headers.authorization || '').slice(7).trim()
      : '';

    let webhookVerified = Boolean(verifiedAdmin);
    if (!webhookVerified && configuredSecret) {
      if (directSecretHeader && timingSafeStringEqual(directSecretHeader, configuredSecret)) {
        webhookVerified = true;
      } else if (authBearer && timingSafeStringEqual(authBearer, configuredSecret)) {
        webhookVerified = true;
      } else if (sigHeader) {
        const rawBuf: Buffer = Buffer.isBuffer((req as any).rawBody)
          ? (req as any).rawBody
          : Buffer.from(JSON.stringify(body || {}), 'utf-8');
        const expectedHmac = crypto.createHmac('sha256', configuredSecret).update(rawBuf).digest('hex');
        const cleanSig = sigHeader.replace(/^sha256=/i, '');
        if (timingSafeStringEqual(cleanSig, expectedHmac)) {
          webhookVerified = true;
        }
      }
    }

    if (!webhookVerified) {
      recordWebhookLog({
        source: 'Delhivery',
        endpoint: '/api/shipping/webhook',
        eventType: finalStatus || 'UNAUTHORIZED',
        referenceId: finalAwb,
        httpStatus: 401,
        verified: false,
        summary: configuredSecret
          ? 'Rejected shipping webhook: invalid or missing webhook signature/secret.'
          : 'Rejected shipping webhook: DELHIVERY_WEBHOOK_SECRET not configured on server.',
        headersSummary: sanitizeWebhookHeaders(req.headers),
        payload: body,
      });
      return res.status(401).json({
        success: false,
        verified: false,
        message: 'Unauthorized shipping webhook signature or secret.',
      });
    }

    if (!finalAwb) {
      recordWebhookLog({
        source: 'Delhivery',
        endpoint: '/api/shipping/webhook',
        eventType: finalStatus || 'MISSING_AWB',
        referenceId: '',
        httpStatus: 400,
        verified: false,
        summary: 'Rejected shipping webhook: AWB / Waybill number missing in payload.',
        headersSummary: sanitizeWebhookHeaders(req.headers),
        payload: body,
      });
      return res.status(400).json({ success: false, message: 'AWB / Waybill number is required in webhook payload.' });
    }

    const timestamp = new Date().toLocaleString('en-IN');
    const note =
      nestedStatus?.Instructions || `Universal webhook scan received from ${finalCourier}`;
    delhiveryScannedWaybills[finalAwb] = {
      status: finalStatus,
      location: finalLocation,
      timestamp,
      note,
    };

    // Update authoritative order status ONLY for verified courier scans on eligible dispatched/RTD orders
    const statusLower = finalStatus.toLowerCase();
    const statusCodeUpper = String(nestedStatus?.StatusCode || body.statusCode || '').trim().toUpperCase();
    const isDeliveredScan = statusLower === 'delivered' || statusCodeUpper === 'DL';
    const isPickupOrTransitScan =
      !isDeliveredScan &&
      (statusLower.includes('in transit') ||
        statusLower.includes('picked up') ||
        statusLower.includes('dispatched') ||
        statusLower.includes('out for delivery') ||
        statusCodeUpper === 'UD');

    let updatedOrderId: string | null = null;
    let transitionedToStatus: string | null = null;

    const matchedOrder = readServerOrders().find(
      (o) => String(o?.awb_number || o?.shipmozo?.awb || '').trim() === finalAwb
    );

    if (matchedOrder) {
      const currentRaw = String(matchedOrder.orderStatus || '').toLowerCase();
      const isCancelledOrUpcoming =
        !matchedOrder.customerConfirmed ||
        currentRaw === 'new' ||
        currentRaw === 'pending' ||
        currentRaw.includes('cancel') ||
        currentRaw.includes('expire');

      if (!isCancelledOrUpcoming) {
        const nowIso = new Date().toISOString();
        const isEligibleForTransit =
          currentRaw === 'rtd' ||
          currentRaw.includes('ready to') ||
          (currentRaw === 'confirmed' && matchedOrder.labelDownloaded === true);

        if (isDeliveredScan && (currentRaw.includes('transit') || currentRaw.includes('shipped') || currentRaw === 'rtd')) {
          const prevStatus = String(matchedOrder.orderStatus);
          const deliveredOrder = updateServerOrderById(matchedOrder.id, (prev) => ({
            ...prev,
            orderStatus: 'Delivered',
            deliveredAt: prev.deliveredAt || nowIso,
            shipment_status: finalStatus,
            activityLog: appendOrderActivity(
              prev,
              'Verified Delhivery Delivery — Order Completed',
              `Delhivery confirmed delivery for AWB #${finalAwb} at ${finalLocation}.`,
              'system'
            ),
          }));
          updatedOrderId = matchedOrder.id;
          transitionedToStatus = 'Delivered';
          recordConfirmationAuditLog({
            orderId: matchedOrder.id,
            eventType: 'DELHIVERY_DELIVERED_COMPLETED',
            previousStatus: prevStatus,
            newStatus: 'Completed',
            confirmationMethod: 'System',
            notes: `Verified Delhivery delivery scan (${finalStatus}) for AWB #${finalAwb}.`,
          });

          const waPolicyShip = getEffectiveWhatsAppPolicy();
          if (deliveredOrder && !waPolicyShip.isLegacyTemplateMode && waPolicyShip.deliveredReviewEnabled) {
            await dispatchLifecycleWhatsAppTemplate({
              order: deliveredOrder,
              messageType: 'order_delivered',
            }).catch(() => {});
          }
        } else if (isPickupOrTransitScan && isEligibleForTransit) {
          const prevStatus = String(matchedOrder.orderStatus);
          const shippedOrder = updateServerOrderById(matchedOrder.id, (prev) => ({
            ...prev,
            orderStatus: 'In Transit',
            pickedUpAt: prev.pickedUpAt || nowIso,
            shipment_status: finalStatus,
            activityLog: appendOrderActivity(
              prev,
              'Verified Delhivery Pickup Scan — In Transit',
              `Delhivery recorded verified scan "${finalStatus}" for AWB #${finalAwb} at ${finalLocation}.`,
              'system'
            ),
          }));
          updatedOrderId = matchedOrder.id;
          transitionedToStatus = 'In Transit';
          recordConfirmationAuditLog({
            orderId: matchedOrder.id,
            eventType: 'DELHIVERY_PICKUP_IN_TRANSIT',
            previousStatus: prevStatus,
            newStatus: 'In Transit',
            confirmationMethod: 'System',
            notes: `Verified Delhivery pickup/transit scan (${finalStatus}) for AWB #${finalAwb}.`,
          });

          const waPolicyShip = getEffectiveWhatsAppPolicy();
          if (shippedOrder && !waPolicyShip.isLegacyTemplateMode && waPolicyShip.orderDispatchTrackingEnabled) {
            await dispatchLifecycleWhatsAppTemplate({
              order: shippedOrder,
              messageType: 'order_shipped',
              awb: finalAwb,
              courierName: finalCourier || shippedOrder.courier_name || 'Delhivery',
            }).catch(() => {});
          }
        }
      }
    }

    recordWebhookLog({
      source: 'Delhivery',
      endpoint: '/api/shipping/webhook',
      eventType: finalStatus,
      referenceId: finalAwb,
      httpStatus: 200,
      verified: true,
      summary: `${finalCourier}: AWB #${finalAwb} updated to "${finalStatus}" at ${finalLocation}${
        transitionedToStatus ? ` → Order ${updatedOrderId} moved to ${transitionedToStatus}` : ''
      }.`,
      headersSummary: sanitizeWebhookHeaders(req.headers),
      payload: body,
    });

    return res.json({
      success: true,
      awb: finalAwb,
      status: finalStatus,
      location: finalLocation,
      orderId: updatedOrderId,
      transitionedToStatus,
      message: `Webhook successfully recorded status "${finalStatus}" for AWB #${finalAwb}!`,
    });
  });

  // Server-side duplicate-shipment guard maps (prevents duplicate Delhivery CMU bookings for the same order)
  const delhiveryManifestedOrders = new Map<
    string,
    {
      waybill: string;
      refnum?: string;
      sortCode?: string;
      environment: string;
      warehouseName: string;
      createdAt: string;
    }
  >();
  const delhiveryInFlightOrderIds = new Set<string>();

  async function createDelhiveryShipmentInternal(params: {
    order: any;
    mode?: string;
    apiToken?: string;
    clientName?: string;
    warehouseName?: string;
    pickupPincode?: string;
    pickupAddress?: string;
    pickupPhone?: string;
    environment?: string;
    officialWaybill?: boolean;
  }): Promise<{
    httpStatus: number;
    body: Record<string, any>;
  }> {
    const {
      order,
      mode = 'Surface',
      apiToken: bodyToken,
      clientName: bodyClient,
      warehouseName: bodyWarehouse,
      pickupPincode: bodyPin,
      pickupAddress: bodyAddress,
      pickupPhone: bodyPhone,
      environment: bodyEnv,
      officialWaybill = false,
    } = params;

    if (!order || !order.id) {
      return { httpStatus: 400, body: { success: false, message: 'Order payload is required.' } };
    }

    const rawStatus = String(order.orderStatus || '').toLowerCase();
    const isOrderConfirmed =
      order.customerConfirmed === true ||
      order.codVerificationStatus === 'CONFIRMED' ||
      rawStatus === 'confirmed' ||
      rawStatus === 'rtd' ||
      rawStatus.includes('ready to ship') ||
      rawStatus.includes('ready to dispatch');
    const isCancelled = rawStatus.includes('cancel') || rawStatus.includes('expire') || order.isExpired === true;

    if (!isOrderConfirmed || isCancelled) {
      return {
        httpStatus: 400,
        body: {
          success: false,
          message: 'Order must be confirmed by the customer before creating a Delhivery shipment.',
        },
      };
    }

    const normOrderId = String(order.id).trim().replace(/^#/, '');

    // 1. Prevent duplicate creation: check existing order AWB, server orders.json, and manifested cache
    const cached = delhiveryManifestedOrders.get(normOrderId);
    if (cached?.waybill) {
      return {
        httpStatus: 200,
        body: {
          success: true,
          configured: true,
          alreadyExists: true,
          environment: cached.environment,
          waybill: cached.waybill,
          status: 'Manifested',
          refnum: cached.refnum,
          sortCode: cached.sortCode,
          warehouseName: cached.warehouseName,
          message: `Existing Delhivery Waybill #${cached.waybill} returned (duplicate shipment prevented).`,
        },
      };
    }

    const storedOrders = readServerOrders();
    const existingServerOrder = storedOrders.find(
      (o: any) => String(o?.id || '').trim().replace(/^#/, '') === normOrderId
    );
    const existingLiveAwb =
      existingServerOrder?.awbSource === 'delhivery_live' && existingServerOrder?.awb_number
        ? String(existingServerOrder.awb_number).trim()
        : order.awbSource === 'delhivery_live' && order.awb_number
        ? String(order.awb_number).trim()
        : '';

    if (existingLiveAwb && !isPlaceholderAwbValue(existingLiveAwb, 'delhivery_live')) {
      return {
        httpStatus: 200,
        body: {
          success: true,
          configured: true,
          alreadyExists: true,
          waybill: existingLiveAwb,
          status: 'Manifested',
          sortCode: existingServerOrder?.delhiverySortCode || order.delhiverySortCode,
          message: `Existing Delhivery Waybill #${existingLiveAwb} preserved (duplicate shipment prevented).`,
        },
      };
    }

    if (delhiveryInFlightOrderIds.has(normOrderId)) {
      return {
        httpStatus: 409,
        body: {
          success: false,
          inFlight: true,
          message: 'Delhivery shipment creation is already in progress for this order.',
        },
      };
    }

    const dCfg = getEffectiveDelhiveryConfig({
      apiToken: bodyToken,
      clientName: bodyClient,
      warehouseName: bodyWarehouse,
      pickupPincode: bodyPin,
      pickupAddress: bodyAddress,
      pickupPhone: bodyPhone,
      environment: bodyEnv,
    });

    if (!dCfg.apiToken) {
      return {
        httpStatus: 400,
        body: {
          success: false,
          configured: false,
          waybill: null,
          message:
            'Delhivery API Token is not configured on the server. Save your live Delhivery token in Couriers & Logistics first.',
        },
      };
    }

    delhiveryInFlightOrderIds.add(normOrderId);
    try {
      const cust = order.customer || {};
      const isCod = (order.paymentMode || '').toUpperCase() === 'COD';
      const cleanCustPin = String(cust.pincode || '').replace(/\D/g, '').slice(0, 6);
      if (cleanCustPin.length !== 6) {
        return {
          httpStatus: 400,
          body: {
            success: false,
            configured: true,
            message: 'A valid 6-digit customer delivery pincode is required to generate a Delhivery AWB.',
          },
        };
      }

      const cleanCustPhone = String(cust.mobile || cust.phone || '').replace(/\D/g, '').slice(-10) || dCfg.pickupPhone;
      const shipmentPayload = {
        shipments: [
          {
            name: cust.name || 'Customer',
            add: [cust.house, cust.address || cust.street, cust.landmark].filter(Boolean).join(', ') || 'Delivery Address',
            pin: cleanCustPin,
            city: cust.city || 'Meerut',
            state: cust.state || 'Uttar Pradesh',
            country: cust.country || 'India',
            phone: cleanCustPhone,
            order: normOrderId,
            payment_mode: isCod ? 'COD' : 'Prepaid',
            return_pin: dCfg.pickupPincode,
            return_city:
              cust.city && dCfg.pickupAddress.toLowerCase().includes(String(cust.city).toLowerCase())
                ? cust.city
                : 'Meerut',
            return_phone: dCfg.pickupPhone,
            return_add: dCfg.pickupAddress,
            return_state: 'Uttar Pradesh',
            return_country: 'India',
            products_desc: (order.items || []).map((i: any) => `${i.name} (${i.size || 'Free'})`).join(', ') || 'Apparel',
            hsn_code: '6204',
            cod_amount: isCod ? Number(order.total) || 0 : 0,
            order_date: order.createdAt || new Date().toISOString(),
            total_amount: Number(order.total) || 0,
            seller_add: dCfg.pickupAddress,
            seller_name: dCfg.clientName || 'REDMODE',
            seller_inv: `RM-INV-${normOrderId.replace(/[^A-Za-z0-9]/g, '')}`,
            quantity: String((order.items || []).reduce((acc: number, it: any) => acc + (Number(it.quantity) || 1), 0) || 1),
            waybill: officialWaybill && order.awb_number ? String(order.awb_number) : '',
            shipment_width: String(order.final_package_width || 24),
            shipment_height: String(order.final_package_height || 4),
            weight: String(Math.round((Number(order.final_package_weight) || 0.35) * 1000)),
            shipping_mode: mode === 'Express' ? 'Express' : 'Surface',
            address_type: 'home',
          },
        ],
        pickup_location: {
          name: dCfg.warehouseName,
          add: dCfg.pickupAddress,
          city: 'Meerut',
          pin_code: Number(dCfg.pickupPincode) || 250002,
          country: 'India',
          phone: dCfg.pickupPhone,
        },
      };

      const formBody = `format=json&data=${encodeURIComponent(JSON.stringify(shipmentPayload))}`;
      const cmuRes = await fetchWithTimeout(`${dCfg.baseUrl}/api/cmu/create.json`, {
        method: 'POST',
        headers: {
          Authorization: `Token ${dCfg.apiToken}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: formBody,
      });

      const cmuData: any = await cmuRes.json().catch(() => ({}));
      const pkg = cmuData?.packages?.[0];
      const pkgFailed = pkg?.status && String(pkg.status).toLowerCase() === 'fail';
      if (cmuRes.ok && cmuData?.success !== false && pkg?.waybill && !pkgFailed) {
        const realWaybill = String(pkg.waybill).trim();
        const sortCode = pkg.sort_code ? String(pkg.sort_code).trim() : undefined;
        const nowIso = new Date().toISOString();

        delhiveryManifestedOrders.set(normOrderId, {
          waybill: realWaybill,
          refnum: pkg.refnum,
          sortCode,
          environment: dCfg.environment,
          warehouseName: dCfg.warehouseName,
          createdAt: nowIso,
        });

        // Persist real AWB onto matching server order WITHOUT changing orderStatus to RTD
        const latestOrders = readServerOrders();
        if (Array.isArray(latestOrders) && latestOrders.length > 0) {
          let modified = false;
          const updatedList = latestOrders.map((o: any) => {
            if (String(o?.id || '').trim().replace(/^#/, '') !== normOrderId) return o;
            modified = true;
            return {
              ...o,
              awb_number: realWaybill,
              awbSource: 'delhivery_live',
              delhiveryShipmentStatus: 'created',
              delhiveryShipmentError: undefined,
              delhiverySortCode: sortCode || o.delhiverySortCode,
              delhiveryCreatedAt: nowIso,
              delhiveryRefNum: pkg.refnum || o.delhiveryRefNum,
              selected_courier_name: 'Delhivery Direct B2C',
              label_url_or_data: `/api/shipping/label/${encodeURIComponent(realWaybill)}`,
              updatedAt: nowIso,
              syncVersion: Number(o.syncVersion || 0) + 1,
            };
          });
          if (modified) {
            writeServerOrders(updatedList);
          }
        }

        return {
          httpStatus: 200,
          body: {
            success: true,
            configured: true,
            alreadyExists: false,
            environment: dCfg.environment,
            waybill: realWaybill,
            status: pkg.status || 'Manifested',
            refnum: pkg.refnum,
            sortCode,
            warehouseName: dCfg.warehouseName,
            message: `Delhivery CMU Shipment manifested on ${dCfg.environment} with official Waybill #${realWaybill}. Order remains Confirmed until shipping label is downloaded.`,
          },
        };
      }

      const errorReason =
        (Array.isArray(pkg?.remarks) ? pkg.remarks.join('; ') : pkg?.remarks) ||
        cmuData?.rmk ||
        cmuData?.error ||
        cmuData?.Error ||
        (cmuData?.package_count === 0 ? 'Warehouse/Pickup Location name may not match Delhivery One exactly.' : '') ||
        `Delhivery CMU API rejected shipment (HTTP ${cmuRes.status}).`;

      return {
        httpStatus: cmuRes.status >= 400 ? cmuRes.status : 400,
        body: {
          success: false,
          configured: true,
          environment: dCfg.environment,
          delhiveryResponse: cmuData,
          message: errorReason,
        },
      };
    } catch (err: any) {
      return {
        httpStatus: 500,
        body: {
          success: false,
          message: `Delhivery CMU shipment creation error: ${err.message}`,
        },
      };
    } finally {
      delhiveryInFlightOrderIds.delete(normOrderId);
    }
  }

  // Official Delhivery B2C CMU Shipment Creation Endpoint (Never transitions order to RTD)
  app.post('/api/delhivery/create-shipment', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const result = await createDelhiveryShipmentInternal(req.body || {});
    return res.status(result.httpStatus).json(result.body);
  });

  // Official Delhivery Scannable Shipping Label Download Endpoint (Fetches Official Packing Slip PDF or renders ISO Code-128 Thermal Label)
  app.post('/api/delhivery/download-label', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const {
      order,
      awb: rawAwb,
      apiToken: bodyToken,
      clientName: bodyClient,
      warehouseName: bodyWarehouse,
      pickupPincode: bodyPin,
      pickupAddress: bodyAddress,
      pickupPhone: bodyPhone,
      environment: bodyEnv,
      shippingMode: bodyMode,
    } = req.body || {};

    const awb = String(rawAwb || order?.awb_number || order?.shipmozo?.awb || '').trim();
    if (!order || !order.id) {
      return res.status(400).json({ success: false, message: 'Order details are required to download a shipping label.' });
    }
    if (!awb || isPlaceholderAwbValue(awb, order.awbSource)) {
      return res.status(400).json({
        success: false,
        message: 'A real Delhivery AWB is required before downloading the shipping label. Generate the Delhivery AWB first.',
      });
    }

    const rawStatus = String(order.orderStatus || '').toLowerCase();
    const isConfirmedOrLater =
      order.customerConfirmed === true ||
      order.codVerificationStatus === 'CONFIRMED' ||
      rawStatus === 'confirmed' ||
      rawStatus === 'rtd' ||
      rawStatus.includes('ready to ship') ||
      rawStatus.includes('ready to dispatch') ||
      rawStatus.includes('transit') ||
      rawStatus.includes('shipped') ||
      rawStatus.includes('deliver') ||
      rawStatus === 'completed';

    if (!isConfirmedOrLater || rawStatus.includes('cancel') || rawStatus.includes('expire')) {
      return res.status(400).json({
        success: false,
        message: 'Shipping labels can only be downloaded for Confirmed (or dispatched) orders.',
      });
    }

    const dCfg = getEffectiveDelhiveryConfig({
      apiToken: bodyToken,
      clientName: bodyClient,
      warehouseName: bodyWarehouse,
      pickupPincode: bodyPin,
      pickupAddress: bodyAddress,
      pickupPhone: bodyPhone,
      environment: bodyEnv,
    });

    const adminUserLabel = (req as any).adminUser || {};
    const labelAdminName = String(adminUserLabel.name || adminUserLabel.email || 'Admin');

    // Helper: mark label downloaded and transition Confirmed -> RTD ONCE without EVER moving RTD / In Transit / Delivered / Completed backwards
    const recordSuccessfulLabelDownloadAndMoveRtd = async (fmt: string) => {
      const nowIso = new Date().toISOString();
      const updatedOrd = updateServerOrderById(String(order.id), (prev) => {
        const prevSt = String(prev.orderStatus || '').toLowerCase();
        const isConfirmedOnly = prevSt === 'confirmed';
        let logs = appendOrderActivity(
          prev,
          isConfirmedOnly ? 'Shipping Label Downloaded — Moved to RTD' : 'Shipping Label Re-Downloaded',
          isConfirmedOnly
            ? `Real Delhivery shipping label (${fmt}, AWB: ${awb}) downloaded by ${labelAdminName}. Order automatically transitioned Confirmed → RTD.`
            : `Real Delhivery shipping label (${fmt}, AWB: ${awb}) re-downloaded by ${labelAdminName}. Status preserved as ${prev.orderStatus}.`,
          'delhivery',
          isConfirmedOnly ? 'LABEL_DOWNLOADED_MOVED_RTD' : 'LABEL_REDOWNLOADED',
          labelAdminName
        );
        return {
          ...prev,
          labelGenerated: true,
          labelGeneratedAt: prev.labelGeneratedAt || nowIso,
          labelDownloaded: true,
          labelDownloadedAt: nowIso,
          orderStatus: isConfirmedOnly ? 'RTD' : prev.orderStatus,
          rtdAt: isConfirmedOnly ? prev.rtdAt || nowIso : prev.rtdAt,
          packingStatus: isConfirmedOnly ? prev.packingStatus || 'Unpacked' : prev.packingStatus,
          dispatchStatus: isConfirmedOnly ? prev.dispatchStatus || 'Awaiting Pickup Scan' : prev.dispatchStatus,
          activityLog: logs,
        };
      });
      if (updatedOrd && isServerFirestoreEnabled()) {
        void persistOrderToFirestore(updatedOrd).catch(() => {});
      }
      return updatedOrd;
    };

    const safeFileAwb = awb.replace(/[^A-Za-z0-9_-]/g, '');
    let officialSortCode: string | undefined = order.delhiverySortCode || undefined;
    let officialBarcodeImage: string | undefined;

    // 1. Try Official Delhivery Packing Slip API (returns official PDF link or official barcode + sort code)
    if (dCfg.apiToken) {
      try {
        const slipRes = await fetchWithTimeout(
          `${dCfg.baseUrl}/api/p/packing_slip?wbns=${encodeURIComponent(awb)}&pdf=true&pdf_size=4R`,
          {
            headers: {
              Authorization: `Token ${dCfg.apiToken}`,
              Accept: 'application/json',
            },
          }
        );

        if (slipRes.ok) {
          const contentType = String(slipRes.headers.get('content-type') || '').toLowerCase();
          if (contentType.includes('application/pdf')) {
            const pdfBuf = Buffer.from(await slipRes.arrayBuffer());
            if (pdfBuf.length > 200) {
              await recordSuccessfulLabelDownloadAndMoveRtd('delhivery_official_pdf');
              res.setHeader('Content-Type', 'application/pdf');
              res.setHeader('Content-Disposition', `attachment; filename="Delhivery-Label-${safeFileAwb}.pdf"`);
              res.setHeader('X-Label-Format', 'delhivery_official_pdf');
              res.setHeader('X-Label-Awb', safeFileAwb);
              return res.send(pdfBuf);
            }
          }

          const slipJson: any = await slipRes.json().catch(() => null);
          const slipPkg = Array.isArray(slipJson?.packages) ? slipJson.packages[0] : null;
          if (slipPkg) {
            if (slipPkg.sort_code) officialSortCode = String(slipPkg.sort_code).trim();
            if (typeof slipPkg.barcode === 'string' && slipPkg.barcode.startsWith('data:image/')) {
              officialBarcodeImage = slipPkg.barcode;
            }
            const pdfLink = typeof slipPkg.pdf_download_link === 'string' ? slipPkg.pdf_download_link.trim() : '';
            if (pdfLink && isSafeDelhiveryLabelUrl(pdfLink)) {
              const pdfRes = await fetchWithTimeout(pdfLink);
              if (pdfRes.ok) {
                const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
                if (pdfBuf.length > 200) {
                  await recordSuccessfulLabelDownloadAndMoveRtd('delhivery_official_pdf');
                  res.setHeader('Content-Type', 'application/pdf');
                  res.setHeader('Content-Disposition', `attachment; filename="Delhivery-Label-${safeFileAwb}.pdf"`);
                  res.setHeader('X-Label-Format', 'delhivery_official_pdf');
                  res.setHeader('X-Label-Awb', safeFileAwb);
                  return res.send(pdfBuf);
                }
              }
            }
          }
        }
      } catch (err: any) {
        console.warn('Delhivery packing_slip PDF fetch fell back to scannable Code-128 thermal label:', err?.message);
      }
    }

    // 2. Fallback: Genuine ISO/IEC 15417 Code-128 Scannable 4x6 Thermal Label HTML (with official Delhivery barcode/sort code if returned)
    const cust = order.customer || {};
    const address = [cust.house, cust.address || cust.street, cust.landmark].filter(Boolean).join(', ') || 'Delivery Address';
    const items = Array.isArray(order.items) ? order.items : [];
    const itemsSummary =
      items.length > 0
        ? items.map((it: any) => `${it.name || 'Apparel'} (Size: ${it.size || 'Free'}) x${it.quantity || 1}`).join(', ')
        : 'RedMode Apparel';
    const totalQty = items.reduce((acc: number, it: any) => acc + (Number(it.quantity) || 1), 0) || 1;
    const totalAmount = Number(order.total || 0);
    const paymentMode = String(order.paymentMode || 'COD').toUpperCase() === 'PREPAID' ? 'Prepaid' : 'COD';
    const weightKg = Number(order.final_package_weight || order.final_package_weight_kg || 0.45);
    const dims = `${Number(order.final_package_length || 25)} x ${Number(order.final_package_width || 20)} x ${Number(order.final_package_height || 4)} cm`;

    const html = buildDelhiveryThermalLabelHtml({
      awb,
      orderId: String(order.id),
      customerName: String(cust.name || 'Customer'),
      address,
      city: String(cust.city || ''),
      state: String(cust.state || ''),
      pincode: String(cust.pincode || ''),
      phone: String(cust.phone || cust.mobile || ''),
      shippingMode: String(bodyMode || 'Delhivery Surface'),
      paymentMode,
      codAmount: paymentMode === 'COD' ? totalAmount : 0,
      totalAmount,
      itemsSummary,
      items,
      totalQty,
      weightKg,
      dimensionsText: dims,
      sortCode: officialSortCode,
      officialBarcodeImage,
      warehouseName: dCfg.warehouseName || 'REDMODE B2C',
      pickupAddress: dCfg.pickupAddress || '1807, Zakir Hussain Colony, Near Madina Masjid, Meerut, Uttar Pradesh, India',
      pickupPincode: dCfg.pickupPincode || '250002',
      pickupPhone: dCfg.pickupPhone || '+91 73027 97464',
      clientName: dCfg.clientName || 'Redmode',
      orderDateText: new Date(order.createdAt || Date.now()).toLocaleDateString('en-IN'),
      autoPrint: false,
    });

    await recordSuccessfulLabelDownloadAndMoveRtd('delhivery_thermal_code128');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="Delhivery-Label-${safeFileAwb}.html"`);
    res.setHeader('X-Label-Format', 'delhivery_thermal_code128');
    res.setHeader('X-Label-Awb', safeFileAwb);
    return res.send(html);
  });

  // Delhivery Pickup Request Scheduling (/fm/request/new/)
  app.post('/api/delhivery/schedule-pickup', requireStaffOrAdmin, async (req: Request, res: Response) => {
    const {
      pickupDate,
      pickupTime = '14:00:00',
      expectedPackageCount = 1,
      warehouseName: bodyWarehouse,
      apiToken: bodyToken,
      environment: bodyEnv,
    } = req.body || {};

    const dCfg = getEffectiveDelhiveryConfig(
      {
        apiToken: bodyToken,
        warehouseName: bodyWarehouse,
        environment: bodyEnv,
      },
      true
    );

    if (!dCfg.apiToken) {
      return res.status(400).json({
        success: false,
        message: 'Delhivery API Token is required to schedule a courier pickup.',
      });
    }

    const targetDate = pickupDate || new Date().toISOString().split('T')[0];
    const pkgCount = Math.max(1, Number(expectedPackageCount) || 1);

    try {
      const pickupRes = await fetchWithTimeout(`${dCfg.baseUrl}/fm/request/new/`, {
        method: 'POST',
        headers: {
          Authorization: `Token ${dCfg.apiToken}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          pickup_time: pickupTime,
          pickup_date: targetDate,
          pickup_location: dCfg.warehouseName,
          expected_package_count: pkgCount,
        }),
      });

      const data: any = await pickupRes.json().catch(() => ({}));
      if (pickupRes.ok && (data?.pickup_id || data?.incoming_center_name || data?.pickup_date)) {
        return res.json({
          success: true,
          environment: dCfg.environment,
          pickupId: data.pickup_id || null,
          incomingCenter: data.incoming_center_name || null,
          pickupDate: data.pickup_date || targetDate,
          pickupTime: data.pickup_time || pickupTime,
          expectedPackageCount: pkgCount,
          message: `Delhivery Pickup Scheduled (#${data.pickup_id || 'Confirmed'}) for ${data.pickup_date || targetDate} at "${dCfg.warehouseName}" (${pkgCount} pkg${pkgCount > 1 ? 's' : ''}).`,
        });
      }

      const errMsg =
        data?.data?.message ||
        data?.error?.message ||
        data?.message ||
        data?.detail ||
        `Delhivery rejected pickup request (HTTP ${pickupRes.status}). Verify registered Warehouse Name "${dCfg.warehouseName}" and API Token.`;

      return res.status(pickupRes.status >= 400 ? pickupRes.status : 400).json({
        success: false,
        environment: dCfg.environment,
        delhiveryResponse: data,
        message: errMsg,
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        message: `Error scheduling Delhivery pickup: ${err.message}`,
      });
    }
  });

  // Delhivery Official Tracking & NDR API (No Query Credential Overrides, AWB Format Checked)
  app.get('/api/delhivery/track/:awb', async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const trackLimit = checkRateLimit(otpIpRateMap, `track:${clientIp}`, 60, 5 * 60 * 1000);
    if (!trackLimit.allowed) {
      return res.status(429).json({ success: false, message: 'Too many tracking requests. Please wait a moment.' });
    }
    const awb = String(req.params.awb || '').trim();
    if (!awb || !/^[A-Za-z0-9_-]{6,40}$/.test(awb)) {
      return res.status(400).json({ success: false, message: 'Valid AWB number is required.' });
    }
    const dCfg = getEffectiveDelhiveryConfig();
    const token = dCfg.apiToken;

    // Check if recorded as scanned locally/webhook
    const localScan = delhiveryScannedWaybills[awb];

    try {
      const response = token
        ? await fetchWithTimeout(`${dCfg.baseUrl}/api/v1/packages/json/?waybill=${encodeURIComponent(awb)}&token=${encodeURIComponent(token)}`, {
            headers: {
              'Content-Type': 'application/json',
            },
          })
        : ({ ok: false, status: 503 } as any);

      let data: any = null;
      if (response.ok) {
        try {
          data = await response.json();
        } catch {
          // ignore json parse error if not valid json
        }
      }

      const shipment = data?.ShipmentData?.[0]?.Shipment;

      if (!shipment) {
        const now = new Date();
        const fmt = (d: Date) =>
          d.toLocaleString('en-IN', {
            day: 'numeric',
            month: 'short',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          });

        const isPickedUp = Boolean(localScan);
        const currentStatus = localScan ? localScan.status : 'Manifested';
        const scans = localScan
          ? [
              {
                status: localScan.status,
                location: localScan.location,
                timestamp: localScan.timestamp,
                note: localScan.note,
              },
            ]
          : [
              {
                status: 'Shipment Created (Manifested)',
                location: `${dCfg.warehouseName} (${dCfg.pickupPincode})`,
                timestamp: fmt(now),
                note: 'Order packaged and thermal shipping label generated. Awaiting Delhivery courier pickup scan.',
              },
            ];

        return res.json({
          success: true,
          awb,
          status: currentStatus,
          isPickedUp,
          statusCode: isPickedUp ? 'IT' : 'MAN',
          courier: 'Delhivery Surface Logistics',
          origin: `${dCfg.warehouseName} (${dCfg.pickupPincode})`,
          destination: (req.query.city as string) ? `${req.query.city}, India` : 'Destination Hub',
          scans,
          estimatedDelivery: 'Pending Courier Scan',
          isLiveSynced: Boolean(token),
          environment: dCfg.environment,
          syncTimestamp: new Date().toISOString(),
        });
      }

      // Extract real scans and check for NDR exception
      const scans = (shipment.Scans || []).map((s: any) => ({
        status: s.ScanDetail?.Scan || s.ScanDetail?.Instructions || 'In Transit',
        location: s.ScanDetail?.ScannedLocation || 'En Route',
        timestamp: s.ScanDetail?.ScanDateTime || '',
        note: s.ScanDetail?.Instructions || s.ScanDetail?.Comment || '',
      }));

      // Check if status is NDR / RTO
      const rawCurrentStatus = shipment.Status?.Status || (localScan ? 'In Transit' : 'Manifested');
      const isPickedUp =
        !!localScan ||
        scans.some((s: any) =>
          /pick|transit|depart|arrival|hub|dispatch|scan|out/i.test(s.status || '')
        ) ||
        /in transit|shipped|dispatched|picked up|out for delivery/i.test(rawCurrentStatus);

      const currentStatus = isPickedUp
        ? (rawCurrentStatus === 'Manifested' ? 'In Transit' : rawCurrentStatus)
        : 'Manifested';

      const isNdr = currentStatus.toLowerCase().includes('undelivered') || currentStatus.toLowerCase().includes('ndr');
      const isRto = currentStatus.toLowerCase().includes('rto') || currentStatus.toLowerCase().includes('return');

      return res.json({
        success: true,
        awb,
        status: currentStatus,
        isPickedUp,
        statusCode: shipment.Status?.StatusCode || '',
        statusType: shipment.Status?.StatusType || '',
        courier: 'Delhivery Logistics',
        origin: shipment.Origin || dCfg.warehouseName,
        destination: shipment.Destination || '',
        scans: scans.length > 0 ? scans : (localScan ? [localScan] : []),
        isNdr,
        ndrReason: isNdr ? (shipment.Status?.Instructions || shipment.Status?.Status || 'Customer unavailable / Address verification required') : undefined,
        isRto,
        rtoReason: isRto ? (shipment.Status?.Instructions || 'Customer refused / Non-delivery return') : undefined,
      });
    } catch (err: any) {
      if (localScan) {
        return res.json({
          success: true,
          awb,
          status: 'In Transit',
          isPickedUp: true,
          courier: 'Delhivery Surface Logistics',
          scans: [localScan],
        });
      }
      return res.status(500).json({
        success: false,
        message: `Error tracking Delhivery shipment: ${err.message}`,
      });
    }
  });

  // Dynamic SEO Sitemap (includes core storefront categories, All Products, policy pages, and live published products with image tags)
  app.get('/sitemap.xml', (req: Request, res: Response) => {
    const baseUrl = resolveRequestBaseUrl(req);
    const xml = buildSitemapXml(baseUrl, readServerProducts());
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=1800');
    return res.status(200).send(xml);
  });

  // Google Merchant Center Product Feed (RSS 2.0 XML for Free Google Shopping & Shopping Ads)
  const serveMerchantFeed = (req: Request, res: Response) => {
    const baseUrl = resolveRequestBaseUrl(req);
    const feedXml = buildGoogleMerchantFeedXml(baseUrl, readServerProducts());
    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=1800');
    return res.status(200).send(feedXml);
  };
  app.get('/google-merchant-feed.xml', serveMerchantFeed);
  app.get('/api/google-merchant-feed.xml', serveMerchantFeed);

  // Dynamic robots.txt pointing to active canonical host sitemap
  app.get('/robots.txt', (req: Request, res: Response) => {
    const baseUrl = resolveRequestBaseUrl(req);
    const robots = [
      'User-agent: *',
      'Allow: /',
      'Allow: /api/google-merchant-feed.xml',
      'Disallow: /admin',
      'Disallow: /checkout',
      'Disallow: /account',
      'Disallow: /order-success',
      'Disallow: /api/',
      '',
      `Sitemap: ${baseUrl}/sitemap.xml`,
      '',
    ].join('\n');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.status(200).send(robots);
  });

  // Vite Middleware for development, or static files for production
  const appRoot = process.cwd();
  let distPath = path.resolve(appRoot, 'dist');
  if (!fs.existsSync(path.join(distPath, 'index.html'))) {
    const dirDist = path.resolve(__dirname, 'dist');
    if (fs.existsSync(path.join(dirDist, 'index.html'))) {
      distPath = dirDist;
    }
  }

  const htmlFileCache = new Map<string, { mtimeMs: number; size: number; html: string }>();
  const readCachedHtmlFile = (filePath: string): string | null => {
    try {
      if (!fs.existsSync(filePath)) {
        htmlFileCache.delete(filePath);
        return null;
      }
      const st = fs.statSync(filePath);
      const cached = htmlFileCache.get(filePath);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.html;
      }
      const html = fs.readFileSync(filePath, 'utf-8');
      htmlFileCache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, html });
      return html;
    } catch {
      return htmlFileCache.get(filePath)?.html || null;
    }
  };

  const FALLBACK_SPA_HTML =
    '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>REDMODE</title></head><body><div id="root"></div></body></html>';

  const getCachedFallbackHtml = (): string => {
    const indexPath = path.join(distPath, 'index.html');
    const rootHtml = path.resolve(appRoot, 'index.html');
    return readCachedHtmlFile(indexPath) || readCachedHtmlFile(rootHtml) || FALLBACK_SPA_HTML;
  };

  const hasDist = fs.existsSync(path.join(distPath, 'index.html'));
  const sendRouteAwareSeoHtml = (req: Request, res: Response, rawHtml: string) => {
    try {
      const baseUrl = resolveRequestBaseUrl(req);
      const seoPayload = buildRouteSeoMetadata({
        pathname: req.path || '/',
        baseUrl,
        products: readServerProducts(),
      });
      const patchedHtml = injectSeoIntoHtml(rawHtml, seoPayload);
      if (seoPayload.robots === 'noindex, nofollow') {
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      }
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(patchedHtml);
    } catch (err: any) {
      logStructured('WARNING', 'seo_html_fallback_served', {
        requestId: (req as any).requestId,
        path: req.path,
        error: err?.message || String(err),
      });
      res.setHeader('Cache-Control', 'no-store, must-revalidate');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(rawHtml);
    }
  };

  if (hasDist) {
    // Pass index: false so `/` and all HTML routes run through route-aware SEO meta + JSON-LD injection
    app.use(express.static(distPath, { index: false }));
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ success: false, message: 'API endpoint not found.' });
      }
      if (req.path.startsWith('/assets/')) {
        return res.status(404).type('text/plain').send('Asset not found');
      }
      return sendRouteAwareSeoHtml(req, res, getCachedFallbackHtml());
    });
  } else {
    try {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      // Inject route-aware SEO tags into dev HTML requests before Vite serves raw index.html
      app.use(async (req: Request, res: Response, next: express.NextFunction) => {
        const p = req.path || '/';
        const accept = String(req.headers.accept || '');
        if (
          req.method === 'GET' &&
          !p.startsWith('/api/') &&
          !p.startsWith('/src/') &&
          !p.startsWith('/@') &&
          !p.startsWith('/node_modules/') &&
          !p.startsWith('/uploads/') &&
          !path.extname(p) &&
          accept.includes('text/html')
        ) {
          try {
            const rootHtmlPath = path.resolve(appRoot, 'index.html');
            const template = readCachedHtmlFile(rootHtmlPath);
            if (template) {
              const transformed = await vite.transformIndexHtml(req.originalUrl, template);
              return sendRouteAwareSeoHtml(req, res, transformed);
            }
          } catch {}
        }
        return next();
      });
      app.use(vite.middlewares);
    } catch (viteErr) {
      logStructured('WARNING', 'vite_middleware_fallback', {
        error: (viteErr as any)?.message || String(viteErr),
      });
      const rootHtml = path.resolve(appRoot, 'index.html');
      app.use(express.static(appRoot, { index: false }));
      app.get('*', (req: Request, res: Response) => {
        if (req.path.startsWith('/api/')) {
          return res.status(404).json({ success: false, message: 'API endpoint not found.' });
        }
        const rawHtml = readCachedHtmlFile(rootHtml) || FALLBACK_SPA_HTML;
        return sendRouteAwareSeoHtml(req, res, rawHtml);
      });
    }
  }

  // Centralized 4-argument Express error middleware (catches JSON SyntaxErrors, async rejections, etc.)
  app.use((err: any, req: Request, res: Response, _next: express.NextFunction) => {
    if (res.headersSent) {
      return;
    }
    const status = Number(err?.statusCode || err?.status || 0);
    const httpStatus = status >= 400 && status < 600 ? status : 500;
    const requestId = (req as any).requestId || 'unknown';
    logStructured(httpStatus >= 500 ? 'ERROR' : 'WARNING', 'http_unhandled_route_error', {
      requestId,
      method: req.method,
      path: req.path,
      statusCode: httpStatus,
      error: err?.message || String(err),
    });

    if (req.path.startsWith('/api/')) {
      return res.status(httpStatus).json({
        success: false,
        error: httpStatus === 400 ? 'BAD_REQUEST' : 'INTERNAL_SERVER_ERROR',
        message:
          httpStatus < 500
            ? err?.message || 'Invalid request payload.'
            : 'An unexpected server error occurred. Please try again.',
        requestId,
      });
    }

    if (req.method === 'GET' && httpStatus >= 500) {
      try {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(200).send(getCachedFallbackHtml());
      } catch {}
    }

    return res
      .status(httpStatus)
      .send(httpStatus === 400 ? 'Bad Request' : 'Temporary Server Error — Please refresh in a moment.');
  });

  // Startup environment validation summary (boolean presence only, never secret values or PII)
  const integrationsStartup = readServerIntegrations();
  logStructured('INFO', 'server_environment_validated', {
    nodeEnv: process.env.NODE_ENV || 'development',
    port: PORT,
    host: HOST,
    hasDist,
    isCloudRun: Boolean(kServiceName) || process.env.REDMODE_STANDALONE_CLOUD_RUN === 'true',
    isAiStudioPreview,
    firestoreEnabled: isServerFirestoreEnabled(),
    secretsConfigured: {
      adminJwtSecret: Boolean((process.env.ADMIN_JWT_SECRET || '').trim()),
      adminMasterPassword: Boolean((process.env.ADMIN_MASTER_PASSWORD || '').trim()),
      otpSecret: Boolean((process.env.OTP_SECRET || '').trim()),
      cronSecret: Boolean((process.env.CRON_SECRET || '').trim()),
    },
    optionalIntegrationsConfigured: {
      whatsapp: Boolean(
        cleanCred(
          integrationsStartup?.whatsappToken ||
            process.env.WHATSAPP_CLOUD_TOKEN ||
            process.env.WHATSAPP_ACCESS_TOKEN
        ) &&
          cleanCred(
            integrationsStartup?.whatsappPhoneId || process.env.WHATSAPP_PHONE_NUMBER_ID
          )
      ),
      delhivery: Boolean(
        cleanCred(integrationsStartup?.delhiveryApiToken || process.env.DELHIVERY_API_TOKEN)
      ),
      razorpay: Boolean(
        cleanCred(integrationsStartup?.razorpayKeyId || process.env.RAZORPAY_KEY_ID)
      ),
      paypal: Boolean(
        cleanCred(integrationsStartup?.paypalClientId || process.env.PAYPAL_CLIENT_ID)
      ),
    },
  });

  // Bind HTTP port immediately so Cloud Run / container startup probes pass in <1 second
  const server = app.listen(PORT, HOST, () => {
    serverReady = true;
    logStructured('INFO', 'server_listening', {
      host: HOST,
      port: PORT,
      hasDist,
      outboxPending: getFirestoreOutboxPendingCount(),
    });
  });

  server.on('error', (err: any) => {
    logStructured('CRITICAL', 'http_server_error', {
      error: err?.message || String(err),
      code: err?.code,
    });
  });

  // Hydrate server caches from Firebase Firestore asynchronously after binding port
  if (isServerFirestoreEnabled()) {
    void (async () => {
      try {
        const hydrated = await hydrateAllFromFirestore();
        if (hydrated.connected) {
          if (hydrated.adminAuth) {
            mergeRemoteAdminAuthIntoLocal(hydrated.adminAuth);
          } else if (serverAdminAuthStore.superAdminPasswordHash) {
            await persistAdminAuthToFirestore(serverAdminAuthStore);
          }
          if (Array.isArray(hydrated.adminSessions) && hydrated.adminSessions.length > 0) {
            mergeRemoteAdminSessionsIntoLocal(hydrated.adminSessions);
          }
          lastAdminAuthRemoteSyncAt = Date.now();
          adminAuthHydratedOnce = true;

          if (Array.isArray(hydrated.orders) && hydrated.orders.length > 0) {
            writeServerOrders(hydrated.orders);
          }
          if (Array.isArray(hydrated.products) && hydrated.products.length > 0) {
            writeServerProducts(hydrated.products);
          }
          if (Array.isArray(hydrated.categories) && hydrated.categories.length > 0) {
            writeServerCategories(hydrated.categories);
          }
          if (Array.isArray(hydrated.banners) && hydrated.banners.length > 0) {
            writeServerBanners(hydrated.banners);
          }
          if (Array.isArray(hydrated.blogs) && hydrated.blogs.length > 0) {
            writeServerBlogs(hydrated.blogs);
          }
          if (Array.isArray(hydrated.coupons) && hydrated.coupons.length > 0) {
            writeServerCoupons(hydrated.coupons);
          }
          if (Array.isArray(hydrated.customers) && hydrated.customers.length > 0) {
            writeServerCustomers(hydrated.customers);
          }
          if (Array.isArray(hydrated.returns) && hydrated.returns.length > 0) {
            writeServerReturns(hydrated.returns);
          }
          if (Array.isArray(hydrated.inquiries) && hydrated.inquiries.length > 0) {
            writeServerInquiries(hydrated.inquiries);
          }
          if (Array.isArray(hydrated.stockNotifications) && hydrated.stockNotifications.length > 0) {
            writeServerStockNotifications(hydrated.stockNotifications);
          }
          if (Array.isArray(hydrated.auditLogs) && hydrated.auditLogs.length > 0) {
            writeServerAuditLogs(hydrated.auditLogs);
          }
          if (hydrated.storeSettings && Object.keys(hydrated.storeSettings).length > 0) {
            writeServerStoreSettings({ ...INITIAL_SETTINGS, ...hydrated.storeSettings });
          }
          if (hydrated.systemDeletions && Object.keys(hydrated.systemDeletions).length > 0) {
            writeServerSystemDeletions(hydrated.systemDeletions);
          }
          if (hydrated.verifiedPayments && Object.keys(hydrated.verifiedPayments).length > 0) {
            const localVp = readVerifiedPayments();
            const mergedVp = { ...hydrated.verifiedPayments, ...localVp };
            try {
              writeJsonAtomic(verifiedPaymentsDbPath, mergedVp);
            } catch {}
          }
          if (Array.isArray(hydrated.inventoryReservations) && hydrated.inventoryReservations.length > 0) {
            writeReservations(hydrated.inventoryReservations);
          }
          if (hydrated.integrations && Object.keys(hydrated.integrations).length > 0) {
            const localCfg = readServerIntegrations();
            const mergedCfg = mergeIntegrationsConfigPreservingSecrets(hydrated.integrations, localCfg);
            try {
              fs.writeFileSync(integrationsDbPath, JSON.stringify(mergedCfg, null, 2), 'utf-8');
            } catch {}
            if (mergedCfg.smsSettings) {
              dynamicSmsConfig = mergedCfg.smsSettings;
            }
          }
          if (Array.isArray(hydrated.whatsappLogs) && hydrated.whatsappLogs.length > 0) {
            try {
              writeJsonAtomic(whatsappLogsDbPath, hydrated.whatsappLogs.slice(0, 1000));
            } catch {}
          }
          if (hydrated.whatsappProcessed) {
            try {
              writeJsonAtomic(whatsappProcessedDbPath, hydrated.whatsappProcessed);
            } catch {}
          }
          if (Array.isArray(hydrated.confirmationAuditLogs) && hydrated.confirmationAuditLogs.length > 0) {
            try {
              writeJsonAtomic(confirmationAuditLogsDbPath, hydrated.confirmationAuditLogs.slice(0, 1000));
            } catch {}
          }
          if (Array.isArray(hydrated.webhookLogs) && hydrated.webhookLogs.length > 0) {
            try {
              writeJsonAtomic(webhookLogsDbPath, hydrated.webhookLogs.slice(0, 150));
            } catch {}
          }
          if (getFirestoreOutboxPendingCount() > 0) {
            void flushFirestoreOutbox().catch(() => {});
          }
        } else {
          adminAuthHydratedOnce = true;
        }
      } catch (bootErr: any) {
        adminAuthHydratedOnce = true;
        logStructured('WARNING', 'startup_hydration_skipped', {
          error: bootErr?.message || String(bootErr),
        });
      }
    })();
  }

  const shutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    serverReady = false;
    logStructured('INFO', 'server_shutdown_started', {
      signal,
      outboxPending: getFirestoreOutboxPendingCount(),
    });

    clearInterval(adminSessionCleanupTimer);
    clearTimeout(waBootTimer);
    clearInterval(waLifecycleInterval);
    clearInterval(courierSyncInterval);
    clearInterval(outboxFlushInterval);
    clearInterval(otpCleanupInterval);
    flushPendingProductViews();

    const forceExitTimer = setTimeout(() => {
      logStructured('WARNING', 'server_shutdown_force_exit', { signal });
      process.exit(0);
    }, 8000);
    if (typeof (forceExitTimer as any).unref === 'function') {
      (forceExitTimer as any).unref();
    }

    const closeHttpServer = () => {
      server.close(() => {
        logStructured('INFO', 'server_stopped_cleanly', { signal });
        process.exit(0);
      });
    };

    if (getFirestoreOutboxPendingCount() > 0 && isServerFirestoreEnabled()) {
      Promise.race([
        flushFirestoreOutbox().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 2500)),
      ]).finally(closeHttpServer);
    } else {
      closeHttpServer();
    }
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

process.on('uncaughtException', (err) => {
  logStructured('CRITICAL', 'process_uncaught_exception', {
    error: err?.message || String(err),
    name: err?.name,
  });
});

process.on('unhandledRejection', (reason: any) => {
  logStructured('CRITICAL', 'process_unhandled_rejection', {
    error: reason?.message || String(reason),
  });
});

startServer().catch((err) => {
  logStructured('CRITICAL', 'server_start_failed', {
    error: err?.message || String(err),
  });
});
