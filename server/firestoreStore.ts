import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue, getFirestore, type Firestore, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { logStructured } from './logger.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
}

export type FirestoreCircuitState = 'closed' | 'open_quota' | 'open_auth' | 'open_transient';

let cachedDb: Firestore | null = null;
let initAttempted = false;
let firestoreConnected = false;
let lastFirestoreError: string | null = null;
let lastFirestoreSuccessAt: string | null = null;
let loadedConfig: FirebaseAppletConfig = {};
let firestoreBackoffUntilMs = 0;
let firestoreBackoffReason: string | null = null;
let circuitState: FirestoreCircuitState = 'closed';
let consecutiveFailures = 0;
let quotaTripCount = 0;
let lastLogWarningAtMs = 0;

// Test-only failure injection (strictly gated by ALLOW_LOCAL_TEST_ENDPOINTS=true)
let testFaultMode: 'none' | 'quota_exhausted' | 'unavailable' = 'none';

const FIRESTORE_QUOTA_BASE_BACKOFF_MS = 2 * 60 * 1000;
const FIRESTORE_QUOTA_MAX_BACKOFF_MS = 15 * 60 * 1000;
const FIRESTORE_PREVIEW_IAM_BACKOFF_MS = 30 * 60 * 1000;
const FIRESTORE_AUTH_PERM_BACKOFF_MS = 10 * 60 * 1000;
const FIRESTORE_TRANSIENT_BASE_MS = 10 * 1000;
const FIRESTORE_TRANSIENT_MAX_MS = 3 * 60 * 1000;

const DEFAULT_OUTBOX_MAX_ITEMS = 500;
const DATA_DIR = process.env.REDMODE_DATA_DIR
  ? path.resolve(process.env.REDMODE_DATA_DIR)
  : path.join(__dirname, '..', 'data');
const OUTBOX_FILE_PATH = path.join(DATA_DIR, 'firestore-outbox.json');

export type CriticalOutboxKind =
  | 'order'
  | 'product'
  | 'product_delete'
  | 'verified_payment'
  | 'reservation'
  | 'checkout_intent'
  | 'customer'
  | 'return'
  | 'admin_auth'
  | 'admin_sessions';

interface OutboxItem {
  key: string;
  kind: CriticalOutboxKind;
  docId: string;
  payload: any;
  enqueuedAt: string;
  attempts: number;
  lastError?: string;
}

let outboxLoaded = false;
let outboxItems: OutboxItem[] = [];
let outboxFlushInFlight: Promise<{ flushed: number; remaining: number; skipped: boolean }> | null = null;
let hydrationInFlight: Promise<HydratedFirestoreState> | null = null;

function ensureOutboxLoaded(): void {
  if (outboxLoaded) return;
  outboxLoaded = true;
  try {
    if (fs.existsSync(OUTBOX_FILE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(OUTBOX_FILE_PATH, 'utf-8'));
      if (Array.isArray(parsed)) {
        outboxItems = parsed.filter((x) => x && typeof x.key === 'string' && typeof x.kind === 'string');
      }
    }
  } catch {
    outboxItems = [];
  }
}

function saveOutboxToDisk(): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpPath = `${OUTBOX_FILE_PATH}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(outboxItems.slice(-DEFAULT_OUTBOX_MAX_ITEMS), null, 2), 'utf-8');
    fs.renameSync(tmpPath, OUTBOX_FILE_PATH);
  } catch {
    // Non-fatal if read-only container filesystem; in-memory queue still preserved
  }
}

function enqueueCriticalOutbox(
  kind: CriticalOutboxKind,
  docId: string,
  payload: any,
  reason?: string
): void {
  ensureOutboxLoaded();
  const key = `${kind}:${String(docId || 'default')}`;
  const cleanPayload = stripUndefinedDeep(payload);
  const existingIdx = outboxItems.findIndex((i) => i.key === key);
  const nextEntry: OutboxItem = {
    key,
    kind,
    docId: String(docId || 'default'),
    payload: cleanPayload,
    enqueuedAt: new Date().toISOString(),
    attempts: existingIdx >= 0 ? outboxItems[existingIdx].attempts : 0,
    lastError: reason ? String(reason).slice(0, 200) : undefined,
  };
  if (existingIdx >= 0) {
    outboxItems[existingIdx] = nextEntry;
  } else {
    outboxItems.push(nextEntry);
    if (outboxItems.length > DEFAULT_OUTBOX_MAX_ITEMS) {
      outboxItems = outboxItems.slice(-DEFAULT_OUTBOX_MAX_ITEMS);
    }
  }
  saveOutboxToDisk();
}

export function getFirestoreOutboxPendingCount(): number {
  ensureOutboxLoaded();
  return outboxItems.length;
}

export function setFirestoreTestFaultMode(
  mode: 'none' | 'quota_exhausted' | 'unavailable'
): void {
  if (process.env.ALLOW_LOCAL_TEST_ENDPOINTS !== 'true') return;
  testFaultMode = mode;
  if (mode === 'none') {
    circuitState = 'closed';
    firestoreBackoffUntilMs = 0;
    firestoreBackoffReason = null;
    consecutiveFailures = 0;
    quotaTripCount = 0;
  }
}

export function isFirestoreInBackoff(): boolean {
  return Date.now() < firestoreBackoffUntilMs;
}

function computeJitterMs(maxJitter = 2500): number {
  return Math.floor(Math.random() * maxJitter);
}

function markFirestoreSuccess(): void {
  const wasDegraded = circuitState !== 'closed' || !firestoreConnected;
  firestoreConnected = true;
  circuitState = 'closed';
  consecutiveFailures = 0;
  quotaTripCount = 0;
  firestoreBackoffUntilMs = 0;
  firestoreBackoffReason = null;
  lastFirestoreError = null;
  lastFirestoreSuccessAt = new Date().toISOString();
  if (wasDegraded) {
    logStructured('INFO', 'firestore_connection_healthy', {
      projectId: loadedConfig.projectId || process.env.GOOGLE_CLOUD_PROJECT || null,
      outboxPending: getFirestoreOutboxPendingCount(),
    });
  }
}

function readFirebaseConfig(): FirebaseAppletConfig {
  const candidates = [
    path.resolve(process.cwd(), 'firebase-applet-config.json'),
    path.resolve(__dirname, '..', 'firebase-applet-config.json'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
        if (parsed && typeof parsed === 'object') {
          return parsed;
        }
      }
    } catch {}
  }
  return {};
}

export function isServerFirestoreEnabled(): boolean {
  if (process.env.REDMODE_DISABLE_FIRESTORE === 'true') return false;
  if (process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true' && testFaultMode === 'none') {
    return false;
  }
  return true;
}

export function toFirestoreDocId(rawId: string, fallbackPrefix = 'doc'): string {
  const cleaned = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return cleaned.slice(0, 128) || `${fallbackPrefix}_${Date.now()}`;
}

export function toFirestoreOrderDocId(orderId: string): string {
  return toFirestoreDocId(orderId, 'ord');
}

export function toFirestoreProductDocId(productId: string): string {
  return toFirestoreDocId(productId, 'prod');
}

/**
 * Recursively removes `undefined` values so Firestore set/merge writes never throw.
 */
export function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value as Record<string, any>)) {
      if (v !== undefined) {
        out[k] = stripUndefinedDeep(v);
      }
    }
    return out as T;
  }
  return value;
}

function classifyFirestoreError(err: any): {
  category: 'quota' | 'permanent_auth' | 'transient';
  retryable: boolean;
  message: string;
} {
  const msg = String(err?.message || err || 'Unknown Firestore error');
  const code = err?.code;
  const isQuota =
    code === 8 ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('Quota exceeded') ||
    msg.includes('429');
  if (isQuota) {
    return { category: 'quota', retryable: false, message: msg };
  }
  const isPermanentAuthOrMissing =
    code === 7 ||
    code === 16 ||
    code === 5 ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('UNAUTHENTICATED') ||
    msg.includes('NOT_FOUND') ||
    msg.includes('Could not load the default credentials');
  if (isPermanentAuthOrMissing) {
    return { category: 'permanent_auth', retryable: false, message: msg };
  }
  return { category: 'transient', retryable: true, message: msg };
}

function isAiStudioPreviewRuntime(): boolean {
  if (process.env.REDMODE_STANDALONE_CLOUD_RUN === 'true') return false;
  const kServiceName = String(process.env.K_SERVICE || '').trim();
  if (/^ais-(dev|pre)-/i.test(kServiceName)) return true;
  if (!kServiceName && process.env.NODE_ENV !== 'production') return true;
  return false;
}

function noteFirestoreError(context: string, err: any) {
  const info = classifyFirestoreError(err);
  firestoreConnected = false;
  consecutiveFailures += 1;
  lastFirestoreError = `${context}: ${info.message}`;
  const isPreview = isAiStudioPreviewRuntime();

  if (info.category === 'quota') {
    quotaTripCount += 1;
    circuitState = 'open_quota';
    const exp = Math.min(
      FIRESTORE_QUOTA_MAX_BACKOFF_MS,
      FIRESTORE_QUOTA_BASE_BACKOFF_MS * Math.pow(2, Math.max(0, quotaTripCount - 1))
    );
    firestoreBackoffUntilMs = Date.now() + exp + computeJitterMs(5000);
    firestoreBackoffReason =
      'Firestore quota exhausted (RESOURCE_EXHAUSTED). Serving from cache and queuing critical writes.';
  } else if (info.category === 'permanent_auth') {
    circuitState = 'open_auth';
    firestoreBackoffUntilMs =
      Date.now() + (isPreview ? FIRESTORE_PREVIEW_IAM_BACKOFF_MS : FIRESTORE_AUTH_PERM_BACKOFF_MS);
    firestoreBackoffReason = isPreview
      ? 'Preview sandbox service account lacks Firestore IAM permissions on this project; serving local cache.'
      : 'Firestore authentication, database, or permissions error; pausing automatic retries.';
  } else {
    circuitState = 'open_transient';
    const exp = Math.min(
      FIRESTORE_TRANSIENT_MAX_MS,
      FIRESTORE_TRANSIENT_BASE_MS * Math.pow(2, Math.min(5, Math.max(0, consecutiveFailures - 1)))
    );
    firestoreBackoffUntilMs = Date.now() + exp + computeJitterMs(3000);
    firestoreBackoffReason =
      'Firestore temporarily unreachable or timed out; applying bounded exponential backoff.';
  }

  const now = Date.now();
  if (now - lastLogWarningAtMs > 15_000) {
    lastLogWarningAtMs = now;
    const isExpectedPreviewIamError = isPreview && info.category === 'permanent_auth';
    if (isExpectedPreviewIamError) {
      logStructured('INFO', 'firestore_preview_cache_mode', {
        context,
        circuitState,
        backoffSeconds: Math.max(1, Math.round((firestoreBackoffUntilMs - now) / 1000)),
        outboxPending: getFirestoreOutboxPendingCount(),
      });
    } else {
      logStructured(info.category === 'quota' ? 'ERROR' : 'WARNING', 'firestore_operation_degraded', {
        context,
        category: info.category,
        circuitState,
        consecutiveFailures,
        backoffSeconds: Math.max(1, Math.round((firestoreBackoffUntilMs - now) / 1000)),
        error: info.message,
        outboxPending: getFirestoreOutboxPendingCount(),
      });
    }
  }
}

export async function verifyFirebaseIdToken(
  idToken: string
): Promise<DecodedIdToken | null> {
  const cleanToken = String(idToken || '').trim();
  if (!cleanToken) return null;
  const cfg = loadedConfig.projectId ? loadedConfig : readFirebaseConfig();
  const projectId = (process.env.GOOGLE_CLOUD_PROJECT || cfg.projectId || '').trim();
  if (!projectId || projectId === 'remixed-project-id') {
    return null;
  }
  try {
    const app = getApps().length > 0 ? getApp() : initializeApp({ projectId });
    return await getAuth(app).verifyIdToken(cleanToken);
  } catch (err: any) {
    logStructured('WARNING', 'firebase_id_token_verify_failed', {
      error: err?.message || String(err),
    });
    return null;
  }
}

async function withFirestoreTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeoutValue: T,
  context = 'firestoreOperation'
): Promise<{ timedOut: boolean; value: T }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  promise.catch(() => {});
  try {
    return await Promise.race([
      promise.then((value) => ({ timedOut: false, value })),
      new Promise<{ timedOut: boolean; value: T }>((resolve) => {
        timer = setTimeout(() => {
          noteFirestoreError(context, new Error(`Firestore operation timed out after ${ms}ms`));
          resolve({ timedOut: true, value: onTimeoutValue });
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function getInjectedTestError(): Error | null {
  if (process.env.ALLOW_LOCAL_TEST_ENDPOINTS !== 'true') return null;
  if (testFaultMode === 'quota_exhausted') {
    const e: any = new Error('8 RESOURCE_EXHAUSTED: Quota exceeded for Firestore.');
    e.code = 8;
    return e;
  }
  if (testFaultMode === 'unavailable') {
    const e: any = new Error('14 UNAVAILABLE: Firestore service temporarily unavailable.');
    e.code = 14;
    return e;
  }
  return null;
}

export function getAdminFirestore(): Firestore | null {
  if (!isServerFirestoreEnabled()) return null;
  if (getInjectedTestError()) return null;
  if (isFirestoreInBackoff()) return null;
  if (initAttempted) return cachedDb;
  initAttempted = true;

  loadedConfig = readFirebaseConfig();
  const projectId = (process.env.GOOGLE_CLOUD_PROJECT || loadedConfig.projectId || '').trim();
  const databaseId = (process.env.FIRESTORE_DATABASE_ID || loadedConfig.firestoreDatabaseId || '').trim();

  if (!projectId || projectId === 'remixed-project-id') {
    lastFirestoreError = 'Firebase projectId not configured.';
    return null;
  }

  try {
    const app = getApps().length > 0 ? getApp() : initializeApp({ projectId });
    cachedDb =
      databaseId && databaseId !== '(default)'
        ? getFirestore(app, databaseId)
        : getFirestore(app);
    return cachedDb;
  } catch (err: any) {
    noteFirestoreError('initializeApp/getFirestore', err);
    cachedDb = null;
    return null;
  }
}

function ensureFirestoreAvailableOrNote(context: string): Firestore | null {
  const testErr = getInjectedTestError();
  if (testErr) {
    noteFirestoreError(context, testErr);
    return null;
  }
  return getAdminFirestore();
}

async function runResilientFirestoreOp<T>(options: {
  context: string;
  timeoutMs: number;
  fallbackValue: T;
  critical?: boolean;
  maxAttempts?: number;
  op: (db: Firestore) => Promise<T>;
}): Promise<{ ok: boolean; value: T; error?: string }> {
  const { context, timeoutMs, fallbackValue, critical = false, maxAttempts = critical ? 2 : 1, op } = options;

  const testErr = getInjectedTestError();
  if (testErr) {
    noteFirestoreError(context, testErr);
    return { ok: false, value: fallbackValue, error: testErr.message };
  }

  if (!isServerFirestoreEnabled()) {
    return { ok: false, value: fallbackValue, error: 'Firestore disabled' };
  }

  // Shed non-critical reads/writes immediately when circuit breaker is open
  if (isFirestoreInBackoff()) {
    return {
      ok: false,
      value: fallbackValue,
      error: firestoreBackoffReason || 'Firestore circuit open',
    };
  }

  const db = getAdminFirestore();
  if (!db) {
    return {
      ok: false,
      value: fallbackValue,
      error: lastFirestoreError || 'Firestore instance unavailable',
    };
  }

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await withFirestoreTimeout(op(db), timeoutMs, fallbackValue, context);
      if (result.timedOut) {
        return { ok: false, value: fallbackValue, error: `Timeout after ${timeoutMs}ms` };
      }
      markFirestoreSuccess();
      return { ok: true, value: result.value };
    } catch (err: any) {
      const info = classifyFirestoreError(err);
      noteFirestoreError(context, err);
      if (!info.retryable || attempt >= maxAttempts) {
        return { ok: false, value: fallbackValue, error: info.message };
      }
      // Bounded jittered delay only for short retryable transient failures on critical ops
      await new Promise((r) => setTimeout(r, 150 * attempt + Math.floor(Math.random() * 150)));
    }
  }

  return { ok: false, value: fallbackValue, error: 'Exhausted retries' };
}

export function getFirestoreStoreStatus() {
  return {
    enabled: isServerFirestoreEnabled(),
    connected: firestoreConnected,
    circuitState,
    consecutiveFailures,
    projectId: loadedConfig.projectId || process.env.GOOGLE_CLOUD_PROJECT || null,
    databaseId: loadedConfig.firestoreDatabaseId || '(default)',
    lastError: lastFirestoreError,
    lastSuccessAt: lastFirestoreSuccessAt,
    backoffUntil: firestoreBackoffUntilMs > Date.now() ? new Date(firestoreBackoffUntilMs).toISOString() : null,
    backoffReason: firestoreBackoffUntilMs > Date.now() ? firestoreBackoffReason : null,
    inBackoff: isFirestoreInBackoff(),
    outboxPendingCount: getFirestoreOutboxPendingCount(),
  };
}

/**
 * Paginated collection reader using cursor pagination (`startAfter`) so large collections
 * never trigger unbounded giant single reads.
 */
async function fetchCollectionPaginated(
  db: Firestore,
  collectionName: string,
  options?: {
    pageSize?: number;
    maxDocs?: number;
    orderByField?: string;
    orderDirection?: 'asc' | 'desc';
  }
): Promise<QueryDocumentSnapshot[]> {
  const pageSize = Math.max(25, Math.min(500, options?.pageSize ?? 200));
  const maxDocs = Math.max(pageSize, options?.maxDocs ?? 1000);
  const docs: QueryDocumentSnapshot[] = [];
  let cursor: QueryDocumentSnapshot | null = null;

  while (docs.length < maxDocs) {
    let queryRef: FirebaseFirestore.Query = db.collection(collectionName);
    if (options?.orderByField) {
      queryRef = queryRef.orderBy(options.orderByField, options.orderDirection || 'desc');
    }
    if (cursor) {
      queryRef = queryRef.startAfter(cursor);
    }
    const batchLimit = Math.min(pageSize, maxDocs - docs.length);
    const snap = await queryRef.limit(batchLimit).get();
    if (snap.empty) break;
    docs.push(...snap.docs);
    if (snap.docs.length < batchLimit) break;
    cursor = snap.docs[snap.docs.length - 1];
  }

  return docs;
}

export interface HydratedFirestoreState {
  connected: boolean;
  orders: any[] | null;
  products: any[] | null;
  categories: any[] | null;
  banners: any[] | null;
  blogs: any[] | null;
  coupons: any[] | null;
  customers: any[] | null;
  returns: any[] | null;
  inquiries: any[] | null;
  stockNotifications: any[] | null;
  auditLogs: any[] | null;
  storeSettings: Record<string, any> | null;
  systemDeletions: Record<string, any> | null;
  verifiedPayments: any[] | null;
  inventoryReservations: any[] | null;
  integrations: Record<string, any> | null;
  whatsappLogs: any[] | null;
  whatsappProcessed: Record<string, any> | null;
  confirmationAuditLogs: any[] | null;
  webhookLogs: any[] | null;
  adminAuth: Record<string, any> | null;
  adminSessions: any[] | null;
}

function emptyHydratedState(): HydratedFirestoreState {
  return {
    connected: false,
    orders: null,
    products: null,
    categories: null,
    banners: null,
    blogs: null,
    coupons: null,
    customers: null,
    returns: null,
    inquiries: null,
    stockNotifications: null,
    auditLogs: null,
    storeSettings: null,
    systemDeletions: null,
    verifiedPayments: null,
    inventoryReservations: null,
    integrations: null,
    whatsappLogs: null,
    whatsappProcessed: null,
    confirmationAuditLogs: null,
    webhookLogs: null,
    adminAuth: null,
    adminSessions: null,
  };
}

/**
 * Single-flight Firestore hydration at boot/recovery.
 * Concurrent calls share the same in-flight promise to avoid duplicate quota usage.
 */
export async function hydrateAllFromFirestore(): Promise<HydratedFirestoreState> {
  if (hydrationInFlight) {
    return hydrationInFlight;
  }

  hydrationInFlight = (async () => {
    const db = ensureFirestoreAvailableOrNote('hydrateAllFromFirestore');
    if (!db) {
      return emptyHydratedState();
    }

    try {
      const timed = await withFirestoreTimeout(
        Promise.all([
          fetchCollectionPaginated(db, 'orders', { pageSize: 200, maxDocs: 1000 }),
          fetchCollectionPaginated(db, 'products', { pageSize: 200, maxDocs: 1000 }),
          fetchCollectionPaginated(db, 'categories', { pageSize: 200, maxDocs: 400 }),
          fetchCollectionPaginated(db, 'banners', { pageSize: 100, maxDocs: 200 }),
          fetchCollectionPaginated(db, 'blogs', { pageSize: 100, maxDocs: 400 }),
          fetchCollectionPaginated(db, 'coupons', { pageSize: 100, maxDocs: 400 }),
          fetchCollectionPaginated(db, 'customers', { pageSize: 200, maxDocs: 1000 }),
          fetchCollectionPaginated(db, 'returns', { pageSize: 200, maxDocs: 800 }),
          fetchCollectionPaginated(db, 'inquiries', { pageSize: 200, maxDocs: 800 }),
          fetchCollectionPaginated(db, 'stock_notifications', { pageSize: 200, maxDocs: 800 }),
          db
            .collection('AuditLog')
            .orderBy('timestamp', 'desc')
            .limit(300)
            .get()
            .catch(() => db.collection('AuditLog').limit(300).get()),
          db.collection('settings').doc('store_settings').get(),
          db.collection('settings').doc('system_deletions').get(),
          fetchCollectionPaginated(db, 'verified_payments', { pageSize: 200, maxDocs: 1000 }),
          fetchCollectionPaginated(db, 'inventory_reservations', { pageSize: 200, maxDocs: 800 }),
          db.collection('settings_private').doc('integrations_config').get(),
          db.collection('settings_private').doc('whatsapp_logs').get(),
          db.collection('settings_private').doc('whatsapp_processed').get(),
          db.collection('settings_private').doc('confirmation_audit_logs').get(),
          db.collection('settings_private').doc('webhook_logs').get(),
          db.collection('settings_private').doc('admin_auth').get(),
          db.collection('settings_private').doc('admin_sessions').get(),
        ]),
        8000,
        null,
        'hydrateAllFromFirestore'
      );

      if (timed.timedOut || !timed.value) {
        return emptyHydratedState();
      }

      const [
        ordersDocs,
        productsDocs,
        categoriesDocs,
        bannersDocs,
        blogsDocs,
        couponsDocs,
        customersDocs,
        returnsDocs,
        inquiriesDocs,
        stockNotificationsDocs,
        auditLogsSnap,
        storeSettingsDoc,
        systemDeletionsDoc,
        verifiedPaymentsDocs,
        reservationsDocs,
        integrationsDoc,
        waLogsDoc,
        waProcessedDoc,
        confirmationAuditLogsDoc,
        webhookLogsDoc,
        adminAuthDoc,
        adminSessionsDoc,
      ] = timed.value;

      markFirestoreSuccess();

      const orders = ordersDocs
        .map((d) => d.data())
        .filter((o) => o && typeof o === 'object' && o.id)
        .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));

      const products = productsDocs
        .map((d) => d.data())
        .filter((p) => p && typeof p === 'object' && p.id);

      const categories = categoriesDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((c) => c && typeof c === 'object' && c.id);

      const banners = bannersDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((b) => b && typeof b === 'object' && b.id);

      const blogs = blogsDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((b) => b && typeof b === 'object' && b.id);

      const coupons = couponsDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((c) => c && typeof c === 'object' && c.id);

      const customers = customersDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((c) => c && typeof c === 'object');

      const returns = returnsDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((r) => r && typeof r === 'object' && r.id)
        .sort(
          (a, b) =>
            Date.parse(b.createdAt || b.requestedAt || '') -
            Date.parse(a.createdAt || a.requestedAt || '')
        );

      const inquiries = inquiriesDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((m) => m && typeof m === 'object' && m.id)
        .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));

      const stockNotifications = stockNotificationsDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((s) => s && typeof s === 'object' && s.id);

      const auditLogs = auditLogsSnap.docs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((a) => a && typeof a === 'object' && a.id)
        .sort(
          (a, b) =>
            Date.parse(b.timestamp || b.createdAt || '') -
            Date.parse(a.timestamp || a.createdAt || '')
        );

      const storeSettings = storeSettingsDoc.exists
        ? (storeSettingsDoc.data() as Record<string, any>)
        : null;
      const systemDeletions = systemDeletionsDoc.exists
        ? (systemDeletionsDoc.data() as Record<string, any>)
        : null;

      const verifiedPayments = verifiedPaymentsDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, referenceId: data?.referenceId || d.id };
        })
        .filter((v) => v && typeof v === 'object');

      const inventoryReservations = reservationsDocs
        .map((d): Record<string, any> => {
          const data = d.data() as Record<string, any>;
          return { ...data, id: data?.id || d.id };
        })
        .filter((r) => r && typeof r === 'object' && r.id);

      const integrations = integrationsDoc.exists
        ? (integrationsDoc.data() as Record<string, any>)
        : null;
      const whatsappLogs =
        waLogsDoc.exists && Array.isArray(waLogsDoc.data()?.items)
          ? waLogsDoc.data()!.items
          : null;
      const whatsappProcessed = waProcessedDoc.exists
        ? (waProcessedDoc.data() as Record<string, any>)
        : null;
      const confirmationAuditLogs =
        confirmationAuditLogsDoc.exists && Array.isArray(confirmationAuditLogsDoc.data()?.items)
          ? confirmationAuditLogsDoc.data()!.items
          : null;
      const webhookLogs =
        webhookLogsDoc.exists && Array.isArray(webhookLogsDoc.data()?.items)
          ? webhookLogsDoc.data()!.items
          : null;
      const adminAuth = adminAuthDoc.exists
        ? (adminAuthDoc.data() as Record<string, any>)
        : null;
      const adminSessions =
        adminSessionsDoc.exists && Array.isArray(adminSessionsDoc.data()?.sessions)
          ? adminSessionsDoc.data()!.sessions
          : null;

      logStructured('INFO', 'firestore_hydration_complete', {
        projectId: loadedConfig.projectId || process.env.GOOGLE_CLOUD_PROJECT || null,
        databaseId: loadedConfig.firestoreDatabaseId || '(default)',
        ordersCount: orders.length,
        productsCount: products.length,
        categoriesCount: categories.length,
        customersCount: customers.length,
      });

      return {
        connected: true,
        orders,
        products,
        categories,
        banners,
        blogs,
        coupons,
        customers,
        returns,
        inquiries,
        stockNotifications,
        auditLogs,
        storeSettings,
        systemDeletions,
        verifiedPayments,
        inventoryReservations,
        integrations,
        whatsappLogs,
        whatsappProcessed,
        confirmationAuditLogs,
        webhookLogs,
        adminAuth,
        adminSessions,
      };
    } catch (err: any) {
      noteFirestoreError('hydrateAllFromFirestore', err);
      return emptyHydratedState();
    } finally {
      hydrationInFlight = null;
    }
  })();

  return hydrationInFlight;
}

export async function fetchOrderFromFirestore(orderId: string): Promise<any | null> {
  if (!orderId) return null;
  const res = await runResilientFirestoreOp<any | null>({
    context: 'fetchOrderFromFirestore',
    timeoutMs: 3000,
    fallbackValue: null,
    op: async (db) => {
      const docId = toFirestoreOrderDocId(orderId);
      const snap = await db.collection('orders').doc(docId).get();
      if (snap.exists) {
        return snap.data() || null;
      }
      const q = await db.collection('orders').where('id', '==', orderId).limit(1).get();
      if (!q.empty) return q.docs[0].data() || null;
      return null;
    },
  });
  return res.value;
}

export async function fetchAllOrdersFromFirestore(): Promise<any[] | null> {
  const res = await runResilientFirestoreOp<any[] | null>({
    context: 'fetchAllOrdersFromFirestore',
    timeoutMs: 5000,
    fallbackValue: null,
    op: async (db) => {
      const docs = await fetchCollectionPaginated(db, 'orders', {
        pageSize: 200,
        maxDocs: 1000,
      });
      return docs
        .map((d) => d.data())
        .filter((o) => o && typeof o === 'object' && o.id)
        .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
    },
  });
  return res.value;
}

export async function persistOrderToFirestore(order: any): Promise<boolean> {
  if (!order?.id) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistOrderToFirestore',
    timeoutMs: 3500,
    fallbackValue: false,
    critical: true,
    op: async (db) => {
      const docId = toFirestoreOrderDocId(order.id);
      const clean = stripUndefinedDeep(order);
      await db.collection('orders').doc(docId).set(clean, { merge: true });
      return true;
    },
  });
  if (!res.ok && isServerFirestoreEnabled()) {
    enqueueCriticalOutbox('order', String(order.id), order, res.error);
  }
  return res.ok;
}

export async function persistProductToFirestore(product: any): Promise<boolean> {
  if (!product?.id) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistProductToFirestore',
    timeoutMs: 3500,
    fallbackValue: false,
    critical: true,
    op: async (db) => {
      const docId = toFirestoreProductDocId(product.id);
      const clean = stripUndefinedDeep(product);
      await db.collection('products').doc(docId).set(clean, { merge: true });
      return true;
    },
  });
  if (!res.ok && isServerFirestoreEnabled()) {
    enqueueCriticalOutbox('product', String(product.id), product, res.error);
  }
  return res.ok;
}

export async function deleteProductFromFirestore(productId: string): Promise<boolean> {
  if (!productId) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'deleteProductFromFirestore',
    timeoutMs: 3000,
    fallbackValue: false,
    critical: true,
    op: async (db) => {
      const docId = toFirestoreProductDocId(productId);
      await db.collection('products').doc(docId).delete();
      return true;
    },
  });
  if (!res.ok && isServerFirestoreEnabled()) {
    enqueueCriticalOutbox('product_delete', String(productId), { id: productId }, res.error);
  }
  return res.ok;
}

// Generic doc collection helpers
async function persistDocToCollection(
  collectionName: string,
  docId: string,
  data: any,
  options?: { critical?: boolean; outboxKind?: CriticalOutboxKind }
): Promise<boolean> {
  if (!docId || !data || typeof data !== 'object') return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: `persist:${collectionName}`,
    timeoutMs: 3000,
    fallbackValue: false,
    critical: Boolean(options?.critical),
    op: async (db) => {
      const safeId = toFirestoreDocId(docId, collectionName.slice(0, 4));
      const clean = stripUndefinedDeep(data);
      await db.collection(collectionName).doc(safeId).set(clean, { merge: true });
      return true;
    },
  });
  if (!res.ok && options?.outboxKind && isServerFirestoreEnabled()) {
    enqueueCriticalOutbox(options.outboxKind, docId, data, res.error);
  }
  return res.ok;
}

async function deleteDocFromCollection(collectionName: string, docId: string): Promise<boolean> {
  if (!docId) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: `delete:${collectionName}`,
    timeoutMs: 2500,
    fallbackValue: false,
    op: async (db) => {
      const safeId = toFirestoreDocId(docId, collectionName.slice(0, 4));
      await db.collection(collectionName).doc(safeId).delete();
      return true;
    },
  });
  return res.ok;
}

export const persistCategoryToFirestore = (cat: any) =>
  persistDocToCollection('categories', cat?.id, cat);
export const deleteCategoryFromFirestore = (id: string) =>
  deleteDocFromCollection('categories', id);

export const persistBannerToFirestore = (banner: any) =>
  persistDocToCollection('banners', banner?.id, banner);
export const deleteBannerFromFirestore = (id: string) =>
  deleteDocFromCollection('banners', id);

export const persistBlogToFirestore = (blog: any) =>
  persistDocToCollection('blogs', blog?.id, blog);
export const deleteBlogFromFirestore = (id: string) =>
  deleteDocFromCollection('blogs', id);

export const persistCouponToFirestore = (coupon: any) =>
  persistDocToCollection('coupons', coupon?.id, coupon);
export const deleteCouponFromFirestore = (id: string) =>
  deleteDocFromCollection('coupons', id);

export const persistReturnToFirestore = (ret: any) =>
  persistDocToCollection('returns', ret?.id, ret, { critical: true, outboxKind: 'return' });
export const persistInquiryToFirestore = (inq: any) =>
  persistDocToCollection('inquiries', inq?.id, inq);
export const persistStockNotificationToFirestore = (note: any) =>
  persistDocToCollection('stock_notifications', note?.id, note);
export const persistAuditLogToFirestore = (entry: any) =>
  persistDocToCollection('AuditLog', entry?.id, entry);

export async function persistCustomerToFirestore(customer: any): Promise<boolean> {
  const docId = String(customer?.id || customer?.phone || customer?.mobile || '').trim();
  if (!docId) return false;
  return persistDocToCollection('customers', docId, customer, {
    critical: true,
    outboxKind: 'customer',
  });
}

export async function fetchCustomerFromFirestore(customerIdOrPhone: string): Promise<any | null> {
  if (!customerIdOrPhone) return null;
  const res = await runResilientFirestoreOp<any | null>({
    context: 'fetchCustomerFromFirestore',
    timeoutMs: 3000,
    fallbackValue: null,
    op: async (db) => {
      const safeId = toFirestoreDocId(customerIdOrPhone, 'cust');
      const snap = await db.collection('customers').doc(safeId).get();
      if (snap.exists) return snap.data() || null;
      const digits = String(customerIdOrPhone).replace(/\D/g, '').slice(-10);
      if (digits.length === 10) {
        const q = await db.collection('customers').where('phone', '==', digits).limit(1).get();
        if (!q.empty) return q.docs[0].data() || null;
        const q2 = await db.collection('customers').doc(digits).get();
        if (q2.exists) return q2.data() || null;
      }
      return null;
    },
  });
  return res.value;
}

export async function persistPublicStoreSettingsToFirestore(
  settings: Record<string, any>
): Promise<boolean> {
  if (!settings || typeof settings !== 'object') return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistPublicStoreSettingsToFirestore',
    timeoutMs: 3000,
    fallbackValue: false,
    op: async (db) => {
      const clean = stripUndefinedDeep({
        ...settings,
        _updatedAt: new Date().toISOString(),
      });
      await db.collection('settings').doc('store_settings').set(clean, { merge: true });
      return true;
    },
  });
  return res.ok;
}

export async function persistSystemDeletionsToFirestore(
  fieldPath:
    | 'deletedProductIds'
    | 'deletedCategoryIds'
    | 'deletedBannerIds'
    | 'deletedBlogIds'
    | 'deletedCouponIds',
  id: string
): Promise<boolean> {
  if (!id) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistSystemDeletionsToFirestore',
    timeoutMs: 2500,
    fallbackValue: false,
    op: async (db) => {
      await db
        .collection('settings')
        .doc('system_deletions')
        .set(
          {
            [fieldPath]: FieldValue.arrayUnion(String(id)),
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        );
      return true;
    },
  });
  return res.ok;
}

export async function persistCheckoutIntentToFirestore(intent: any): Promise<boolean> {
  if (!intent?.intentId) return false;
  return persistDocToCollection('checkout_intents', intent.intentId, intent, {
    critical: true,
    outboxKind: 'checkout_intent',
  });
}

export async function persistReservationToFirestore(reservation: any): Promise<boolean> {
  if (!reservation?.id) return false;
  return persistDocToCollection('inventory_reservations', reservation.id, reservation, {
    critical: true,
    outboxKind: 'reservation',
  });
}

export async function persistVerifiedPaymentToFirestore(refId: string, record: any): Promise<boolean> {
  if (!refId || !record) return false;
  return persistDocToCollection(
    'verified_payments',
    refId,
    { ...record, referenceId: refId },
    { critical: true, outboxKind: 'verified_payment' }
  );
}

/**
 * Atomically binds a verified gateway payment reference ID to a single order ID in Firestore
 * so a single Razorpay/PayPal payment cannot be replayed across multiple orders.
 * If Firestore is temporarily unreachable, defers cleanly to the verified-payment outbox while
 * preserving local file atomicity check (never silently drops payment claims).
 */
export async function claimVerifiedPaymentAtomicallyFirestore(
  refId: string,
  orderId: string,
  fallbackRecord?: Record<string, any>
): Promise<{ ok: boolean; reason?: string; record?: any }> {
  const res = await runResilientFirestoreOp<{ ok: boolean; reason?: string; record?: any }>({
    context: 'claimVerifiedPaymentAtomicallyFirestore',
    timeoutMs: 3500,
    fallbackValue: { ok: true, record: fallbackRecord },
    critical: true,
    op: async (db) => {
      const docId = toFirestoreDocId(refId, 'pay');
      const ref = db.collection('verified_payments').doc(docId);
      return await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const existing = snap.exists ? (snap.data() as Record<string, any>) : null;
        const base = existing || fallbackRecord || null;
        if (!base) {
          return { ok: false, reason: 'Payment has not been verified by gateway.' };
        }
        if (base.claimedOrderId && String(base.claimedOrderId) !== String(orderId)) {
          return {
            ok: false,
            reason: `Payment reference ${refId} is already bound to order ${base.claimedOrderId}.`,
          };
        }
        const next = stripUndefinedDeep({
          ...base,
          referenceId: refId,
          claimedOrderId: orderId,
          claimedAt: base.claimedAt || new Date().toISOString(),
        });
        tx.set(ref, next, { merge: true });
        return { ok: true, record: next };
      });
    },
  });

  if (!res.ok) {
    if (fallbackRecord && isServerFirestoreEnabled()) {
      enqueueCriticalOutbox(
        'verified_payment',
        refId,
        {
          ...fallbackRecord,
          referenceId: refId,
          claimedOrderId: orderId,
          claimedAt: fallbackRecord.claimedAt || new Date().toISOString(),
        },
        res.error
      );
    }
    return { ok: true, record: fallbackRecord };
  }

  return res.value;
}

/**
 * Non-critical analytics write: sheds immediately when Firestore circuit is open or quota-exhausted.
 */
export async function recordAnalyticsEventInFirestore(
  event: Record<string, any>
): Promise<boolean> {
  if (!event?.id || isFirestoreInBackoff()) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'recordAnalyticsEventInFirestore',
    timeoutMs: 2000,
    fallbackValue: false,
    critical: false,
    maxAttempts: 1,
    op: async (db) => {
      const safeEventId = toFirestoreDocId(event.id, 'evt');
      await db
        .collection('analytics_events')
        .doc(safeEventId)
        .set(
          stripUndefinedDeep({
            ...event,
            id: safeEventId,
            createdAt: FieldValue.serverTimestamp(),
          })
        );
      if (event.categorySlug) {
        const catId = toFirestoreDocId(event.categorySlug, 'cat');
        await db
          .collection('analytics_categories')
          .doc(catId)
          .set(
            {
              categorySlug: catId,
              categoryName: String(event.categoryName || catId).slice(0, 200),
              views: FieldValue.increment(1),
              lastViewedAt: String(event.timestamp || new Date().toISOString()),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
      }
      if (event.productId) {
        const prodId = toFirestoreProductDocId(event.productId);
        await db
          .collection('analytics_products')
          .doc(prodId)
          .set(
            {
              productId: prodId,
              productName: String(event.productName || prodId).slice(0, 300),
              categorySlug: event.categorySlug
                ? toFirestoreDocId(event.categorySlug, 'cat')
                : null,
              views: FieldValue.increment(1),
              lastViewedAt: String(event.timestamp || new Date().toISOString()),
              updatedAt: FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        await db
          .collection('products')
          .doc(prodId)
          .update({ views: FieldValue.increment(1) })
          .catch(() => {});
      }
      return true;
    },
  });
  return res.ok;
}

export async function checkDistributedRateLimitInFirestore(
  bucketKey: string,
  maxRequests: number,
  windowMs: number
): Promise<{ allowed: boolean; remaining: number; resetAt: number } | null> {
  if (isFirestoreInBackoff()) return null;
  const hash = crypto.createHash('sha256').update(String(bucketKey)).digest('hex').slice(0, 40);
  const now = Date.now();
  const res = await runResilientFirestoreOp<{
    allowed: boolean;
    remaining: number;
    resetAt: number;
  } | null>({
    context: 'checkDistributedRateLimitInFirestore',
    timeoutMs: 1500,
    fallbackValue: null,
    critical: false,
    maxAttempts: 1,
    op: async (db) => {
      const ref = db.collection('rate_limits').doc(`rl_${hash}`);
      return await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const data = snap.exists ? (snap.data() as any) : null;
        if (!data || typeof data.resetAt !== 'number' || data.resetAt <= now) {
          const nextReset = now + windowMs;
          tx.set(ref, { count: 1, resetAt: nextReset, updatedAt: now });
          return { allowed: true, remaining: Math.max(0, maxRequests - 1), resetAt: nextReset };
        }
        const nextCount = Number(data.count || 0) + 1;
        if (nextCount > maxRequests) {
          return { allowed: false, remaining: 0, resetAt: data.resetAt };
        }
        tx.set(ref, { count: nextCount, resetAt: data.resetAt, updatedAt: now }, { merge: true });
        return {
          allowed: true,
          remaining: Math.max(0, maxRequests - nextCount),
          resetAt: data.resetAt,
        };
      });
    },
  });
  return res.value;
}

export async function persistIntegrationsToFirestore(cfg: Record<string, any>): Promise<boolean> {
  if (!cfg || typeof cfg !== 'object') return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistIntegrationsToFirestore',
    timeoutMs: 2500,
    fallbackValue: false,
    op: async (db) => {
      const clean = stripUndefinedDeep({
        ...cfg,
        _updatedAt: new Date().toISOString(),
      });
      await db.collection('settings_private').doc('integrations_config').set(clean, { merge: true });
      return true;
    },
  });
  return res.ok;
}

export async function persistWhatsAppLogsToFirestore(logs: any[]): Promise<boolean> {
  if (isFirestoreInBackoff()) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistWhatsAppLogsToFirestore',
    timeoutMs: 2500,
    fallbackValue: false,
    op: async (db) => {
      const cleanItems = stripUndefinedDeep(logs.slice(0, 300));
      await db.collection('settings_private').doc('whatsapp_logs').set({
        items: cleanItems,
        updatedAt: new Date().toISOString(),
      });
      return true;
    },
  });
  return res.ok;
}

export async function persistWhatsAppProcessedToFirestore(
  state: Record<string, any>
): Promise<boolean> {
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistWhatsAppProcessedToFirestore',
    timeoutMs: 2500,
    fallbackValue: false,
    op: async (db) => {
      const clean = stripUndefinedDeep({
        ...state,
        updatedAt: new Date().toISOString(),
      });
      await db.collection('settings_private').doc('whatsapp_processed').set(clean);
      return true;
    },
  });
  return res.ok;
}

export async function persistConfirmationAuditLogsToFirestore(logs: any[]): Promise<boolean> {
  if (isFirestoreInBackoff()) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistConfirmationAuditLogsToFirestore',
    timeoutMs: 2500,
    fallbackValue: false,
    op: async (db) => {
      const cleanItems = stripUndefinedDeep(logs.slice(0, 300));
      await db.collection('settings_private').doc('confirmation_audit_logs').set({
        items: cleanItems,
        updatedAt: new Date().toISOString(),
      });
      return true;
    },
  });
  return res.ok;
}

export async function persistWebhookLogsToFirestore(logs: any[]): Promise<boolean> {
  if (isFirestoreInBackoff()) return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistWebhookLogsToFirestore',
    timeoutMs: 2500,
    fallbackValue: false,
    op: async (db) => {
      const cleanItems = stripUndefinedDeep(logs.slice(0, 150));
      await db.collection('settings_private').doc('webhook_logs').set({
        items: cleanItems,
        updatedAt: new Date().toISOString(),
      });
      return true;
    },
  });
  return res.ok;
}

export async function fetchAdminAuthFromFirestore(): Promise<Record<string, any> | null> {
  const res = await runResilientFirestoreOp<Record<string, any> | null>({
    context: 'fetchAdminAuthFromFirestore',
    timeoutMs: 2000,
    fallbackValue: null,
    op: async (db) => {
      const snap = await db.collection('settings_private').doc('admin_auth').get();
      return snap.exists ? (snap.data() as Record<string, any>) : null;
    },
  });
  return res.value;
}

export async function persistAdminAuthToFirestore(authStore: Record<string, any>): Promise<boolean> {
  if (!authStore || typeof authStore !== 'object') return false;
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistAdminAuthToFirestore',
    timeoutMs: 2500,
    fallbackValue: false,
    critical: true,
    op: async (db) => {
      const clean = stripUndefinedDeep({
        ...authStore,
        updatedAt: new Date().toISOString(),
      });
      await db.collection('settings_private').doc('admin_auth').set(clean);
      return true;
    },
  });
  if (!res.ok && isServerFirestoreEnabled()) {
    enqueueCriticalOutbox('admin_auth', 'admin_auth', authStore, res.error);
  }
  return res.ok;
}

export async function fetchAdminSessionsFromFirestore(): Promise<any[] | null> {
  const res = await runResilientFirestoreOp<any[] | null>({
    context: 'fetchAdminSessionsFromFirestore',
    timeoutMs: 2000,
    fallbackValue: null,
    op: async (db) => {
      const snap = await db.collection('settings_private').doc('admin_sessions').get();
      if (!snap.exists) return null;
      const data = snap.data();
      return Array.isArray(data?.sessions) ? data.sessions : [];
    },
  });
  return res.value;
}

export async function persistAdminSessionsToFirestore(sessions: any[]): Promise<boolean> {
  if (!Array.isArray(sessions)) return false;
  const trimmed = sessions.slice(-200);
  const res = await runResilientFirestoreOp<boolean>({
    context: 'persistAdminSessionsToFirestore',
    timeoutMs: 2500,
    fallbackValue: false,
    critical: true,
    op: async (db) => {
      const cleanSessions = stripUndefinedDeep(trimmed);
      await db.collection('settings_private').doc('admin_sessions').set({
        sessions: cleanSessions,
        updatedAt: new Date().toISOString(),
      });
      return true;
    },
  });
  if (!res.ok && isServerFirestoreEnabled()) {
    enqueueCriticalOutbox('admin_sessions', 'admin_sessions', trimmed, res.error);
  }
  return res.ok;
}

/**
 * Replays queued critical writes (orders, payment claims, reservations, product stock, customers)
 * once Firestore recovers from temporary outage or quota exhaustion.
 */
export async function flushFirestoreOutbox(): Promise<{
  flushed: number;
  remaining: number;
  skipped: boolean;
}> {
  ensureOutboxLoaded();
  if (outboxItems.length === 0) {
    return { flushed: 0, remaining: 0, skipped: false };
  }
  if (!isServerFirestoreEnabled() || isFirestoreInBackoff() || getInjectedTestError()) {
    return { flushed: 0, remaining: outboxItems.length, skipped: true };
  }
  if (outboxFlushInFlight) {
    return outboxFlushInFlight;
  }

  outboxFlushInFlight = (async () => {
    let flushed = 0;
    const db = getAdminFirestore();
    if (!db) {
      return { flushed: 0, remaining: outboxItems.length, skipped: true };
    }

    const snapshot = [...outboxItems];
    const remaining: OutboxItem[] = [];

    for (let i = 0; i < snapshot.length; i++) {
      const item = snapshot[i];
      if (isFirestoreInBackoff() || getInjectedTestError()) {
        remaining.push(...snapshot.slice(i));
        break;
      }

      try {
        const res = await withFirestoreTimeout(
          (async () => {
            switch (item.kind) {
              case 'order': {
                const docId = toFirestoreOrderDocId(item.docId);
                await db.collection('orders').doc(docId).set(stripUndefinedDeep(item.payload), { merge: true });
                return true;
              }
              case 'product': {
                const docId = toFirestoreProductDocId(item.docId);
                await db.collection('products').doc(docId).set(stripUndefinedDeep(item.payload), { merge: true });
                return true;
              }
              case 'product_delete': {
                const docId = toFirestoreProductDocId(item.docId);
                await db.collection('products').doc(docId).delete();
                return true;
              }
              case 'verified_payment': {
                const docId = toFirestoreDocId(item.docId, 'pay');
                await db.collection('verified_payments').doc(docId).set(stripUndefinedDeep(item.payload), { merge: true });
                return true;
              }
              case 'reservation': {
                const docId = toFirestoreDocId(item.docId, 'inve');
                await db.collection('inventory_reservations').doc(docId).set(stripUndefinedDeep(item.payload), { merge: true });
                return true;
              }
              case 'checkout_intent': {
                const docId = toFirestoreDocId(item.docId, 'chec');
                await db.collection('checkout_intents').doc(docId).set(stripUndefinedDeep(item.payload), { merge: true });
                return true;
              }
              case 'customer': {
                const docId = toFirestoreDocId(item.docId, 'cust');
                await db.collection('customers').doc(docId).set(stripUndefinedDeep(item.payload), { merge: true });
                return true;
              }
              case 'return': {
                const docId = toFirestoreDocId(item.docId, 'retu');
                await db.collection('returns').doc(docId).set(stripUndefinedDeep(item.payload), { merge: true });
                return true;
              }
              case 'admin_auth': {
                await db.collection('settings_private').doc('admin_auth').set(
                  stripUndefinedDeep({ ...item.payload, updatedAt: new Date().toISOString() })
                );
                return true;
              }
              case 'admin_sessions': {
                await db.collection('settings_private').doc('admin_sessions').set({
                  sessions: stripUndefinedDeep(Array.isArray(item.payload) ? item.payload : []),
                  updatedAt: new Date().toISOString(),
                });
                return true;
              }
              default:
                return true;
            }
          })(),
          3000,
          false,
          `outboxFlush:${item.kind}`
        );

        if (res.timedOut || !res.value) {
          remaining.push({ ...item, attempts: item.attempts + 1, lastError: 'Timed out' });
          remaining.push(...snapshot.slice(i + 1));
          break;
        }
        markFirestoreSuccess();
        flushed += 1;
      } catch (err: any) {
        noteFirestoreError(`outboxFlush:${item.kind}`, err);
        remaining.push({
          ...item,
          attempts: item.attempts + 1,
          lastError: String(err?.message || err).slice(0, 200),
        });
        remaining.push(...snapshot.slice(i + 1));
        break;
      }
    }

    outboxItems = remaining;
    saveOutboxToDisk();
    if (flushed > 0) {
      logStructured('INFO', 'firestore_outbox_flushed', {
        flushed,
        remaining: outboxItems.length,
      });
    }
    return { flushed, remaining: outboxItems.length, skipped: false };
  })().finally(() => {
    outboxFlushInFlight = null;
  });

  return outboxFlushInFlight;
}
