import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getAuth, type DecodedIdToken } from 'firebase-admin/auth';
import { FieldValue, getFirestore, type Firestore } from 'firebase-admin/firestore';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseAppletConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
}

let cachedDb: Firestore | null = null;
let initAttempted = false;
let firestoreConnected = false;
let lastFirestoreError: string | null = null;
let loadedConfig: FirebaseAppletConfig = {};
let warnedOnce = false;
let firestoreBackoffUntilMs = 0;
let firestoreBackoffReason: string | null = null;

const FIRESTORE_QUOTA_BACKOFF_MS = 15 * 60 * 1000;
const FIRESTORE_PREVIEW_IAM_BACKOFF_MS = 30 * 60 * 1000;

export function isFirestoreInBackoff(): boolean {
  return Date.now() < firestoreBackoffUntilMs;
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
  if (process.env.ALLOW_LOCAL_TEST_ENDPOINTS === 'true') return false;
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

function noteFirestoreError(context: string, err: any) {
  const msg = String(err?.message || err || 'Unknown Firestore error');
  firestoreConnected = false;
  lastFirestoreError = `${context}: ${msg}`;

  const isQuotaExhausted =
    err?.code === 8 ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('Quota exceeded') ||
    msg.includes('429');
  const isPreviewIamDenial =
    process.env.REDMODE_STANDALONE_CLOUD_RUN !== 'true' &&
    (err?.code === 7 || msg.includes('PERMISSION_DENIED'));

  if (isQuotaExhausted) {
    firestoreBackoffUntilMs = Date.now() + FIRESTORE_QUOTA_BACKOFF_MS;
    firestoreBackoffReason = 'Firestore quota exhausted (RESOURCE_EXHAUSTED). Cooling down before retry.';
  } else if (isPreviewIamDenial) {
    firestoreBackoffUntilMs = Date.now() + FIRESTORE_PREVIEW_IAM_BACKOFF_MS;
    firestoreBackoffReason = 'Preview sandbox service account lacks Firestore IAM permissions.';
  }

  if (!warnedOnce) {
    warnedOnce = true;
    if (isPreviewIamDenial) {
      console.log(
        '[Firestore Admin] Preview sandbox running with local cache (production Cloud Run connects directly to Firestore).'
      );
    } else if (isQuotaExhausted) {
      console.warn(
        `[Firestore Admin] ${context} hit daily quota limit (RESOURCE_EXHAUSTED). Pausing Firestore calls for 15 minutes and serving from local cache.`
      );
    } else {
      console.warn(`[Firestore Admin] ${context} failed (falling back to local cache): ${msg}`);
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
    console.warn('[Firebase Auth] verifyIdToken failed:', err?.message || err);
    return null;
  }
}

async function withFirestoreTimeout<T>(
  promise: Promise<T>,
  ms: number,
  onTimeoutValue: T
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(onTimeoutValue), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function getAdminFirestore(): Firestore | null {
  if (!isServerFirestoreEnabled()) return null;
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

export function getFirestoreStoreStatus() {
  return {
    enabled: isServerFirestoreEnabled(),
    connected: firestoreConnected,
    projectId: loadedConfig.projectId || process.env.GOOGLE_CLOUD_PROJECT || null,
    databaseId: loadedConfig.firestoreDatabaseId || '(default)',
    lastError: lastFirestoreError,
    backoffUntil: firestoreBackoffUntilMs > Date.now() ? new Date(firestoreBackoffUntilMs).toISOString() : null,
    backoffReason: firestoreBackoffUntilMs > Date.now() ? firestoreBackoffReason : null,
  };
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

export async function hydrateAllFromFirestore(): Promise<HydratedFirestoreState> {
  const db = getAdminFirestore();
  if (!db) {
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

  try {
    const [
      ordersSnap,
      productsSnap,
      categoriesSnap,
      bannersSnap,
      blogsSnap,
      couponsSnap,
      customersSnap,
      returnsSnap,
      inquiriesSnap,
      stockNotificationsSnap,
      auditLogsSnap,
      storeSettingsDoc,
      systemDeletionsDoc,
      verifiedPaymentsSnap,
      reservationsSnap,
      integrationsDoc,
      waLogsDoc,
      waProcessedDoc,
      confirmationAuditLogsDoc,
      webhookLogsDoc,
      adminAuthDoc,
      adminSessionsDoc,
    ] = await Promise.all([
      db.collection('orders').limit(500).get(),
      db.collection('products').limit(500).get(),
      db.collection('categories').limit(200).get(),
      db.collection('banners').limit(100).get(),
      db.collection('blogs').limit(200).get(),
      db.collection('coupons').limit(200).get(),
      db.collection('customers').limit(500).get(),
      db.collection('returns').limit(500).get(),
      db.collection('inquiries').limit(500).get(),
      db.collection('stock_notifications').limit(500).get(),
      db.collection('AuditLog').orderBy('timestamp', 'desc').limit(300).get().catch(() => db.collection('AuditLog').limit(300).get()),
      db.collection('settings').doc('store_settings').get(),
      db.collection('settings').doc('system_deletions').get(),
      db.collection('verified_payments').limit(500).get(),
      db.collection('inventory_reservations').limit(500).get(),
      db.collection('settings_private').doc('integrations_config').get(),
      db.collection('settings_private').doc('whatsapp_logs').get(),
      db.collection('settings_private').doc('whatsapp_processed').get(),
      db.collection('settings_private').doc('confirmation_audit_logs').get(),
      db.collection('settings_private').doc('webhook_logs').get(),
      db.collection('settings_private').doc('admin_auth').get(),
      db.collection('settings_private').doc('admin_sessions').get(),
    ]);

    firestoreConnected = true;
    firestoreBackoffUntilMs = 0;
    firestoreBackoffReason = null;
    lastFirestoreError = null;

    const orders = ordersSnap.docs
      .map((d) => d.data())
      .filter((o) => o && typeof o === 'object' && o.id)
      .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));

    const products = productsSnap.docs
      .map((d) => d.data())
      .filter((p) => p && typeof p === 'object' && p.id);

    const categories = categoriesSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, id: data?.id || d.id };
      })
      .filter((c) => c && typeof c === 'object' && c.id);

    const banners = bannersSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, id: data?.id || d.id };
      })
      .filter((b) => b && typeof b === 'object' && b.id);

    const blogs = blogsSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, id: data?.id || d.id };
      })
      .filter((b) => b && typeof b === 'object' && b.id);

    const coupons = couponsSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, id: data?.id || d.id };
      })
      .filter((c) => c && typeof c === 'object' && c.id);

    const customers = customersSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, id: data?.id || d.id };
      })
      .filter((c) => c && typeof c === 'object');

    const returns = returnsSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, id: data?.id || d.id };
      })
      .filter((r) => r && typeof r === 'object' && r.id)
      .sort((a, b) => Date.parse(b.createdAt || b.requestedAt || '') - Date.parse(a.createdAt || a.requestedAt || ''));

    const inquiries = inquiriesSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, id: data?.id || d.id };
      })
      .filter((m) => m && typeof m === 'object' && m.id)
      .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));

    const stockNotifications = stockNotificationsSnap.docs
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
      .sort((a, b) => Date.parse(b.timestamp || b.createdAt || '') - Date.parse(a.timestamp || a.createdAt || ''));

    const storeSettings = storeSettingsDoc.exists ? (storeSettingsDoc.data() as Record<string, any>) : null;
    const systemDeletions = systemDeletionsDoc.exists ? (systemDeletionsDoc.data() as Record<string, any>) : null;

    const verifiedPayments = verifiedPaymentsSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, referenceId: data?.referenceId || d.id };
      })
      .filter((v) => v && typeof v === 'object');

    const inventoryReservations = reservationsSnap.docs
      .map((d): Record<string, any> => {
        const data = d.data() as Record<string, any>;
        return { ...data, id: data?.id || d.id };
      })
      .filter((r) => r && typeof r === 'object' && r.id);

    const integrations = integrationsDoc.exists ? (integrationsDoc.data() as Record<string, any>) : null;
    const whatsappLogs = waLogsDoc.exists && Array.isArray(waLogsDoc.data()?.items) ? waLogsDoc.data()!.items : null;
    const whatsappProcessed = waProcessedDoc.exists ? (waProcessedDoc.data() as Record<string, any>) : null;
    const confirmationAuditLogs =
      confirmationAuditLogsDoc.exists && Array.isArray(confirmationAuditLogsDoc.data()?.items)
        ? confirmationAuditLogsDoc.data()!.items
        : null;
    const webhookLogs =
      webhookLogsDoc.exists && Array.isArray(webhookLogsDoc.data()?.items) ? webhookLogsDoc.data()!.items : null;
    const adminAuth = adminAuthDoc.exists ? (adminAuthDoc.data() as Record<string, any>) : null;
    const adminSessions =
      adminSessionsDoc.exists && Array.isArray(adminSessionsDoc.data()?.sessions)
        ? adminSessionsDoc.data()!.sessions
        : null;

    console.log(
      `[Firestore Admin] Connected to ${loadedConfig.projectId}/${loadedConfig.firestoreDatabaseId || '(default)'} — hydrated ${orders.length} order(s), ${products.length} product(s), ${categories.length} category(s), ${customers.length} customer(s).`
    );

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
    firestoreConnected = false;
    noteFirestoreError('hydrateAllFromFirestore', err);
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
}

export async function fetchOrderFromFirestore(orderId: string): Promise<any | null> {
  const db = getAdminFirestore();
  if (!db) return null;
  try {
    const docId = toFirestoreOrderDocId(orderId);
    const snap = await db.collection('orders').doc(docId).get();
    firestoreConnected = true;
    if (snap.exists) {
      return snap.data() || null;
    }
    const q = await db.collection('orders').where('id', '==', orderId).limit(1).get();
    if (!q.empty) return q.docs[0].data() || null;
    return null;
  } catch (err: any) {
    noteFirestoreError('fetchOrderFromFirestore', err);
    return null;
  }
}

export async function fetchAllOrdersFromFirestore(): Promise<any[] | null> {
  const db = getAdminFirestore();
  if (!db) return null;
  try {
    const snap = await db.collection('orders').limit(500).get();
    firestoreConnected = true;
    return snap.docs
      .map((d) => d.data())
      .filter((o) => o && typeof o === 'object' && o.id)
      .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
  } catch (err: any) {
    noteFirestoreError('fetchAllOrdersFromFirestore', err);
    return null;
  }
}

export async function persistOrderToFirestore(order: any): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !order?.id) return false;
  try {
    const docId = toFirestoreOrderDocId(order.id);
    const clean = stripUndefinedDeep(order);
    await db.collection('orders').doc(docId).set(clean, { merge: true });
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistOrderToFirestore', err);
    return false;
  }
}

export async function persistProductToFirestore(product: any): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !product?.id) return false;
  try {
    const docId = toFirestoreProductDocId(product.id);
    const clean = stripUndefinedDeep(product);
    await db.collection('products').doc(docId).set(clean, { merge: true });
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistProductToFirestore', err);
    return false;
  }
}

export async function deleteProductFromFirestore(productId: string): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !productId) return false;
  try {
    const docId = toFirestoreProductDocId(productId);
    await db.collection('products').doc(docId).delete();
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('deleteProductFromFirestore', err);
    return false;
  }
}

// Generic doc collection helpers
async function persistDocToCollection(collectionName: string, docId: string, data: any): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !docId || !data || typeof data !== 'object') return false;
  try {
    const safeId = toFirestoreDocId(docId, collectionName.slice(0, 4));
    const clean = stripUndefinedDeep(data);
    await db.collection(collectionName).doc(safeId).set(clean, { merge: true });
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError(`persist:${collectionName}`, err);
    return false;
  }
}

async function deleteDocFromCollection(collectionName: string, docId: string): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !docId) return false;
  try {
    const safeId = toFirestoreDocId(docId, collectionName.slice(0, 4));
    await db.collection(collectionName).doc(safeId).delete();
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError(`delete:${collectionName}`, err);
    return false;
  }
}

export const persistCategoryToFirestore = (cat: any) => persistDocToCollection('categories', cat?.id, cat);
export const deleteCategoryFromFirestore = (id: string) => deleteDocFromCollection('categories', id);

export const persistBannerToFirestore = (banner: any) => persistDocToCollection('banners', banner?.id, banner);
export const deleteBannerFromFirestore = (id: string) => deleteDocFromCollection('banners', id);

export const persistBlogToFirestore = (blog: any) => persistDocToCollection('blogs', blog?.id, blog);
export const deleteBlogFromFirestore = (id: string) => deleteDocFromCollection('blogs', id);

export const persistCouponToFirestore = (coupon: any) => persistDocToCollection('coupons', coupon?.id, coupon);
export const deleteCouponFromFirestore = (id: string) => deleteDocFromCollection('coupons', id);

export const persistReturnToFirestore = (ret: any) => persistDocToCollection('returns', ret?.id, ret);
export const persistInquiryToFirestore = (inq: any) => persistDocToCollection('inquiries', inq?.id, inq);
export const persistStockNotificationToFirestore = (note: any) =>
  persistDocToCollection('stock_notifications', note?.id, note);
export const persistAuditLogToFirestore = (entry: any) =>
  persistDocToCollection('AuditLog', entry?.id, entry);

export async function persistCustomerToFirestore(customer: any): Promise<boolean> {
  const docId = String(customer?.id || customer?.phone || customer?.mobile || '').trim();
  if (!docId) return false;
  return persistDocToCollection('customers', docId, customer);
}

export async function fetchCustomerFromFirestore(customerIdOrPhone: string): Promise<any | null> {
  const db = getAdminFirestore();
  if (!db || !customerIdOrPhone) return null;
  try {
    const safeId = toFirestoreDocId(customerIdOrPhone, 'cust');
    const snap = await db.collection('customers').doc(safeId).get();
    firestoreConnected = true;
    if (snap.exists) return snap.data() || null;
    const digits = String(customerIdOrPhone).replace(/\D/g, '').slice(-10);
    if (digits.length === 10) {
      const q = await db.collection('customers').where('phone', '==', digits).limit(1).get();
      if (!q.empty) return q.docs[0].data() || null;
      const q2 = await db.collection('customers').doc(digits).get();
      if (q2.exists) return q2.data() || null;
    }
    return null;
  } catch (err: any) {
    noteFirestoreError('fetchCustomerFromFirestore', err);
    return null;
  }
}

export async function persistPublicStoreSettingsToFirestore(settings: Record<string, any>): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !settings || typeof settings !== 'object') return false;
  try {
    const clean = stripUndefinedDeep({
      ...settings,
      _updatedAt: new Date().toISOString(),
    });
    await db.collection('settings').doc('store_settings').set(clean, { merge: true });
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistPublicStoreSettingsToFirestore', err);
    return false;
  }
}

export async function persistSystemDeletionsToFirestore(
  fieldPath: 'deletedProductIds' | 'deletedCategoryIds' | 'deletedBannerIds' | 'deletedBlogIds' | 'deletedCouponIds',
  id: string
): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !id) return false;
  try {
    await db.collection('settings').doc('system_deletions').set(
      {
        [fieldPath]: FieldValue.arrayUnion(String(id)),
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistSystemDeletionsToFirestore', err);
    return false;
  }
}

export async function persistCheckoutIntentToFirestore(intent: any): Promise<boolean> {
  if (!intent?.intentId) return false;
  return persistDocToCollection('checkout_intents', intent.intentId, intent);
}

export async function persistReservationToFirestore(reservation: any): Promise<boolean> {
  if (!reservation?.id) return false;
  return persistDocToCollection('inventory_reservations', reservation.id, reservation);
}

export async function persistVerifiedPaymentToFirestore(refId: string, record: any): Promise<boolean> {
  if (!refId || !record) return false;
  return persistDocToCollection('verified_payments', refId, { ...record, referenceId: refId });
}

/**
 * Atomically binds a verified gateway payment reference ID to a single order ID in Firestore
 * so a single Razorpay/PayPal payment cannot be replayed across multiple orders.
 */
export async function claimVerifiedPaymentAtomicallyFirestore(
  refId: string,
  orderId: string,
  fallbackRecord?: Record<string, any>
): Promise<{ ok: boolean; reason?: string; record?: any }> {
  const db = getAdminFirestore();
  if (!db) {
    return { ok: true, record: fallbackRecord };
  }
  const docId = toFirestoreDocId(refId, 'pay');
  const ref = db.collection('verified_payments').doc(docId);
  try {
    const result = await db.runTransaction(async (tx) => {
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
    firestoreConnected = true;
    return result;
  } catch (err: any) {
    noteFirestoreError('claimVerifiedPaymentAtomicallyFirestore', err);
    return { ok: true, record: fallbackRecord };
  }
}

export async function recordAnalyticsEventInFirestore(event: Record<string, any>): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !event?.id) return false;
  try {
    const safeEventId = toFirestoreDocId(event.id, 'evt');
    await db.collection('analytics_events').doc(safeEventId).set(
      stripUndefinedDeep({
        ...event,
        id: safeEventId,
        createdAt: FieldValue.serverTimestamp(),
      })
    );
    if (event.categorySlug) {
      const catId = toFirestoreDocId(event.categorySlug, 'cat');
      await db.collection('analytics_categories').doc(catId).set(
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
      await db.collection('analytics_products').doc(prodId).set(
        {
          productId: prodId,
          productName: String(event.productName || prodId).slice(0, 300),
          categorySlug: event.categorySlug ? toFirestoreDocId(event.categorySlug, 'cat') : null,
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
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('recordAnalyticsEventInFirestore', err);
    return false;
  }
}

export async function checkDistributedRateLimitInFirestore(
  bucketKey: string,
  maxRequests: number,
  windowMs: number
): Promise<{ allowed: boolean; remaining: number; resetAt: number } | null> {
  const db = getAdminFirestore();
  if (!db) return null;
  const hash = crypto.createHash('sha256').update(String(bucketKey)).digest('hex').slice(0, 40);
  const ref = db.collection('rate_limits').doc(`rl_${hash}`);
  const now = Date.now();
  try {
    const out = await withFirestoreTimeout(
      db.runTransaction(async (tx) => {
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
        return { allowed: true, remaining: Math.max(0, maxRequests - nextCount), resetAt: data.resetAt };
      }),
      2500,
      null
    );
    if (out) firestoreConnected = true;
    return out;
  } catch (err: any) {
    noteFirestoreError('checkDistributedRateLimitInFirestore', err);
    return null;
  }
}

export async function persistIntegrationsToFirestore(cfg: Record<string, any>): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !cfg || typeof cfg !== 'object') return false;
  try {
    const clean = stripUndefinedDeep({
      ...cfg,
      _updatedAt: new Date().toISOString(),
    });
    await db.collection('settings_private').doc('integrations_config').set(clean, { merge: true });
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistIntegrationsToFirestore', err);
    return false;
  }
}

export async function persistWhatsAppLogsToFirestore(logs: any[]): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db) return false;
  try {
    const cleanItems = stripUndefinedDeep(logs.slice(0, 300));
    await db.collection('settings_private').doc('whatsapp_logs').set({
      items: cleanItems,
      updatedAt: new Date().toISOString(),
    });
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistWhatsAppLogsToFirestore', err);
    return false;
  }
}

export async function persistWhatsAppProcessedToFirestore(state: Record<string, any>): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db) return false;
  try {
    const clean = stripUndefinedDeep({
      ...state,
      updatedAt: new Date().toISOString(),
    });
    await db.collection('settings_private').doc('whatsapp_processed').set(clean);
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistWhatsAppProcessedToFirestore', err);
    return false;
  }
}

export async function persistConfirmationAuditLogsToFirestore(logs: any[]): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db) return false;
  try {
    const cleanItems = stripUndefinedDeep(logs.slice(0, 300));
    await db.collection('settings_private').doc('confirmation_audit_logs').set({
      items: cleanItems,
      updatedAt: new Date().toISOString(),
    });
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistConfirmationAuditLogsToFirestore', err);
    return false;
  }
}

export async function persistWebhookLogsToFirestore(logs: any[]): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db) return false;
  try {
    const cleanItems = stripUndefinedDeep(logs.slice(0, 150));
    await db.collection('settings_private').doc('webhook_logs').set({
      items: cleanItems,
      updatedAt: new Date().toISOString(),
    });
    firestoreConnected = true;
    return true;
  } catch (err: any) {
    noteFirestoreError('persistWebhookLogsToFirestore', err);
    return false;
  }
}

export async function fetchAdminAuthFromFirestore(): Promise<Record<string, any> | null> {
  const db = getAdminFirestore();
  if (!db) return null;
  try {
    const snap = await withFirestoreTimeout(
      db.collection('settings_private').doc('admin_auth').get(),
      3000,
      null as any
    );
    if (!snap) return null;
    firestoreConnected = true;
    return snap.exists ? (snap.data() as Record<string, any>) : null;
  } catch (err: any) {
    noteFirestoreError('fetchAdminAuthFromFirestore', err);
    return null;
  }
}

export async function persistAdminAuthToFirestore(authStore: Record<string, any>): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !authStore || typeof authStore !== 'object') return false;
  try {
    const clean = stripUndefinedDeep({
      ...authStore,
      updatedAt: new Date().toISOString(),
    });
    const ok = await withFirestoreTimeout(
      db.collection('settings_private').doc('admin_auth').set(clean).then(() => true),
      3500,
      false
    );
    if (ok) firestoreConnected = true;
    return ok;
  } catch (err: any) {
    noteFirestoreError('persistAdminAuthToFirestore', err);
    return false;
  }
}

export async function fetchAdminSessionsFromFirestore(): Promise<any[] | null> {
  const db = getAdminFirestore();
  if (!db) return null;
  try {
    const snap = await withFirestoreTimeout(
      db.collection('settings_private').doc('admin_sessions').get(),
      3000,
      null as any
    );
    if (!snap) return null;
    firestoreConnected = true;
    if (!snap.exists) return null;
    const data = snap.data();
    return Array.isArray(data?.sessions) ? data.sessions : [];
  } catch (err: any) {
    noteFirestoreError('fetchAdminSessionsFromFirestore', err);
    return null;
  }
}

export async function persistAdminSessionsToFirestore(sessions: any[]): Promise<boolean> {
  const db = getAdminFirestore();
  if (!db || !Array.isArray(sessions)) return false;
  try {
    const cleanSessions = stripUndefinedDeep(sessions.slice(-200));
    const ok = await withFirestoreTimeout(
      db
        .collection('settings_private')
        .doc('admin_sessions')
        .set({
          sessions: cleanSessions,
          updatedAt: new Date().toISOString(),
        })
        .then(() => true),
      3500,
      false
    );
    if (ok) firestoreConnected = true;
    return ok;
  } catch (err: any) {
    noteFirestoreError('persistAdminSessionsToFirestore', err);
    return false;
  }
}
