#!/usr/bin/env node
/**
 * RedMode Non-Destructive Data Backup, Audit & Reconciliation Script
 *
 * Usage:
 *   node scripts/backup-and-reconcile.mjs --dry-run
 *   node scripts/backup-and-reconcile.mjs --backup
 *   node scripts/backup-and-reconcile.mjs --reconcile --confirm-reconcile
 *   node scripts/backup-and-reconcile.mjs --dry-run --data-dir=./data
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { initializeApp, getApps, getApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const args = process.argv.slice(2);
const isDryRun = args.includes('--dry-run') || (!args.includes('--backup') && !args.includes('--reconcile'));
const doBackup = args.includes('--backup') || args.includes('--reconcile');
const doReconcile = args.includes('--reconcile');
const confirmReconcile = args.includes('--confirm-reconcile');
const dataDirArg = args.find((a) => a.startsWith('--data-dir='));
const dataDir = path.resolve(
  dataDirArg ? dataDirArg.slice('--data-dir='.length) : process.env.REDMODE_DATA_DIR || path.join(process.cwd(), 'data')
);

function readConfig() {
  const cfgPath = path.join(process.cwd(), 'firebase-applet-config.json');
  if (!fs.existsSync(cfgPath)) return {};
  return JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
}

function readLocalJson(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return fallback;
  }
}

function normalizeWaOrderId(rawId) {
  return String(rawId || '')
    .trim()
    .replace(/^#+/, '')
    .toUpperCase()
    .replace(/[^A-Z0-9-]/g, '');
}

function normalizePhone10(rawPhone) {
  return String(rawPhone || '').replace(/\D/g, '').slice(-10);
}

function stripUndefined(val) {
  if (val === undefined) return undefined;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(stripUndefined).filter((x) => x !== undefined);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) out[k] = stripUndefined(v);
  }
  return out;
}

function mergeOrdersMonotonic(primary, secondary) {
  if (!primary) return secondary;
  if (!secondary) return primary;
  const pVer = Number(primary.syncVersion || 0);
  const sVer = Number(secondary.syncVersion || 0);
  const newer = sVer > pVer ? { ...primary, ...secondary } : { ...secondary, ...primary };

  // Never lose irreversible fulfillment, verification, payment, or confirmation flags
  const customerConfirmed = Boolean(primary.customerConfirmed || secondary.customerConfirmed);
  const paymentVerified = Boolean(primary.paymentVerified || secondary.paymentVerified);
  const inventoryRestored = Boolean(primary.inventoryRestored || secondary.inventoryRestored);
  const awb_number = newer.awb_number || primary.awb_number || secondary.awb_number;
  const trackingNumber = newer.trackingNumber || primary.trackingNumber || secondary.trackingNumber;

  const pStatus = String(primary.status || '');
  const sStatus = String(secondary.status || '');
  let finalStatus = newer.status;
  if (pStatus === 'Delivered' || sStatus === 'Delivered') finalStatus = 'Delivered';
  else if (pStatus === 'Cancelled' || sStatus === 'Cancelled') {
    if (finalStatus !== 'Delivered') finalStatus = 'Cancelled';
  }

  return {
    ...newer,
    status: finalStatus,
    customerConfirmed,
    paymentVerified,
    inventoryRestored,
    ...(awb_number ? { awb_number } : {}),
    ...(trackingNumber ? { trackingNumber } : {}),
    syncVersion: Math.max(pVer, sVer, 1),
  };
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

async function connectDb() {
  if (process.env.REDMODE_DISABLE_FIRESTORE === 'true') {
    return { db: null, projectId: null, databaseId: null };
  }
  const cfg = readConfig();
  const projectId = (process.env.GOOGLE_CLOUD_PROJECT || cfg.projectId || '').trim();
  const databaseId = (process.env.FIRESTORE_DATABASE_ID || cfg.firestoreDatabaseId || '').trim();
  if (!projectId) return { db: null, projectId: null, databaseId: null };
  try {
    const app = getApps().length > 0 ? getApp() : initializeApp({ projectId });
    const db = databaseId && databaseId !== '(default)' ? getFirestore(app, databaseId) : getFirestore(app);
    // Probe read
    await db.collection('settings').doc('store_settings').get();
    return { db, projectId, databaseId: databaseId || '(default)' };
  } catch (err) {
    console.warn(`[Backup/Reconcile] Firestore unavailable (${err?.message || err}); continuing with local data only.`);
    return { db: null, projectId, databaseId: databaseId || '(default)' };
  }
}

async function run() {
  console.log('=== REDMODE DATA BACKUP & RECONCILIATION ===');
  console.log(`Mode: ${isDryRun ? 'DRY-RUN (read-only)' : doReconcile ? 'BACKUP + RECONCILE' : 'BACKUP ONLY'}`);
  console.log(`Data Directory: ${dataDir}`);

  if (doReconcile && !isDryRun && !confirmReconcile) {
    console.error('Refusing --reconcile without --confirm-reconcile flag.');
    process.exit(2);
  }

  const localFiles = {
    orders: readLocalJson(path.join(dataDir, 'orders.json'), []),
    products: readLocalJson(path.join(dataDir, 'products.json'), []),
    categories: readLocalJson(path.join(dataDir, 'categories.json'), []),
    banners: readLocalJson(path.join(dataDir, 'banners.json'), []),
    blogs: readLocalJson(path.join(dataDir, 'blogs.json'), []),
    coupons: readLocalJson(path.join(dataDir, 'coupons.json'), []),
    customers: readLocalJson(path.join(dataDir, 'customers.json'), []),
    returns: readLocalJson(path.join(dataDir, 'returns.json'), []),
    inquiries: readLocalJson(path.join(dataDir, 'inquiries.json'), []),
    verifiedPayments: readLocalJson(path.join(dataDir, 'verified-payments.json'), {}),
    whatsappLogs: readLocalJson(path.join(dataDir, 'whatsapp-logs.json'), []),
    whatsappProcessed: readLocalJson(path.join(dataDir, 'whatsapp-processed.json'), {}),
    confirmationAuditLogs: readLocalJson(path.join(dataDir, 'confirmation-audit-logs.json'), []),
    webhookLogs: readLocalJson(path.join(dataDir, 'webhook-logs.json'), []),
    integrationsConfig: readLocalJson(path.join(dataDir, 'integrations-config.json'), {}),
    adminAuth: readLocalJson(path.join(dataDir, 'admin-auth.json'), null),
    adminSessions: readLocalJson(path.join(dataDir, 'admin-sessions.json'), []),
    storeSettings: readLocalJson(path.join(dataDir, 'store-settings.json'), null),
  };

  const { db, projectId, databaseId } = await connectDb();
  console.log(`Firestore: ${db ? `CONNECTED (${projectId}/${databaseId})` : 'NOT CONNECTED'}`);

  const remoteData = {
    orders: [],
    products: [],
    categories: [],
    banners: [],
    blogs: [],
    coupons: [],
    customers: [],
    returns: [],
    inquiries: [],
    AuditLog: [],
    verified_payments: [],
    settings: {},
    settings_private: {},
  };

  if (db) {
    const colNames = [
      'orders',
      'products',
      'categories',
      'banners',
      'blogs',
      'coupons',
      'customers',
      'returns',
      'inquiries',
      'AuditLog',
      'verified_payments',
    ];
    for (const c of colNames) {
      const snap = await db.collection(c).get();
      remoteData[c] = snap.docs.map((d) => ({ _docId: d.id, ...d.data() }));
    }
    for (const docId of ['store_settings', 'system_deletions']) {
      const s = await db.collection('settings').doc(docId).get();
      if (s.exists) remoteData.settings[docId] = s.data();
    }
    for (const docId of [
      'integrations_config',
      'whatsapp_logs',
      'whatsapp_processed',
      'confirmation_audit_logs',
      'webhook_logs',
      'admin_auth',
      'admin_sessions',
    ]) {
      const s = await db.collection('settings_private').doc(docId).get();
      if (s.exists) remoteData.settings_private[docId] = s.data();
    }
  }

  // Reconcile report (orders + customers + products)
  const orderMap = new Map();
  let duplicateOrderCount = 0;
  for (const srcList of [remoteData.orders, Array.isArray(localFiles.orders) ? localFiles.orders : []]) {
    for (const ord of srcList) {
      if (!ord || !ord.id) continue;
      const key = normalizeWaOrderId(ord.id) || String(ord.id);
      if (orderMap.has(key)) {
        duplicateOrderCount += 1;
        orderMap.set(key, mergeOrdersMonotonic(orderMap.get(key), ord));
      } else {
        orderMap.set(key, ord);
      }
    }
  }

  const productMap = new Map();
  for (const srcList of [remoteData.products, Array.isArray(localFiles.products) ? localFiles.products : []]) {
    for (const p of srcList) {
      if (!p || !p.id) continue;
      const existing = productMap.get(p.id);
      productMap.set(p.id, existing ? { ...existing, ...p } : p);
    }
  }

  const customerMap = new Map();
  let duplicateCustomerCount = 0;
  for (const srcList of [remoteData.customers, Array.isArray(localFiles.customers) ? localFiles.customers : []]) {
    for (const c of srcList) {
      if (!c || typeof c !== 'object') continue;
      const phone10 = normalizePhone10(c.phone || c.mobile || c.mobileOrEmail);
      const key = phone10 || String(c.id || c._docId || '').trim();
      if (!key) continue;
      if (customerMap.has(key)) {
        duplicateCustomerCount += 1;
        customerMap.set(key, { ...customerMap.get(key), ...c, id: customerMap.get(key).id || c.id || key });
      } else {
        customerMap.set(key, { ...c, id: c.id || key });
      }
    }
  }

  const counts = {
    local: {
      orders: Array.isArray(localFiles.orders) ? localFiles.orders.length : 0,
      products: Array.isArray(localFiles.products) ? localFiles.products.length : 0,
      customers: Array.isArray(localFiles.customers) ? localFiles.customers.length : 0,
      whatsappLogs: Array.isArray(localFiles.whatsappLogs) ? localFiles.whatsappLogs.length : 0,
      verifiedPayments: Object.keys(localFiles.verifiedPayments || {}).length,
    },
    firestore: {
      orders: remoteData.orders.length,
      products: remoteData.products.length,
      customers: remoteData.customers.length,
      categories: remoteData.categories.length,
      banners: remoteData.banners.length,
      blogs: remoteData.blogs.length,
      coupons: remoteData.coupons.length,
      returns: remoteData.returns.length,
      inquiries: remoteData.inquiries.length,
      verifiedPayments: remoteData.verified_payments.length,
    },
    reconciled: {
      orders: orderMap.size,
      products: productMap.size,
      customers: customerMap.size,
      duplicateOrdersMerged: duplicateOrderCount,
      duplicateCustomersMerged: duplicateCustomerCount,
    },
  };

  console.log('Summary Counts:', JSON.stringify(counts, null, 2));

  if (doBackup && !isDryRun) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = path.join(process.cwd(), 'backups', `backup-${ts}`);
    fs.mkdirSync(outDir, { recursive: true });
    const snapshotPayload = {
      createdAt: new Date().toISOString(),
      projectId,
      databaseId,
      counts,
      localFiles,
      remoteData,
    };
    const serialized = JSON.stringify(snapshotPayload, null, 2);
    const snapshotPath = path.join(outDir, 'snapshot.json');
    fs.writeFileSync(snapshotPath, serialized, 'utf-8');
    const manifest = {
      createdAt: snapshotPayload.createdAt,
      snapshotFile: 'snapshot.json',
      sha256: sha256(serialized),
      bytes: Buffer.byteLength(serialized, 'utf-8'),
      counts,
    };
    fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
    console.log(`Backup written safely to ${outDir} (sha256=${manifest.sha256})`);
  }

  if (doReconcile && !isDryRun) {
    if (!db) {
      console.error('Cannot reconcile to Firestore because Firestore connection is unavailable.');
      process.exit(1);
    }
    let batch = db.batch();
    let ops = 0;
    const commitIfNeeded = async (force = false) => {
      if (ops >= 400 || (force && ops > 0)) {
        await batch.commit();
        batch = db.batch();
        ops = 0;
      }
    };

    for (const order of orderMap.values()) {
      const docId = String(order.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!docId) continue;
      batch.set(db.collection('orders').doc(docId), stripUndefined(order), { merge: true });
      ops += 1;
      await commitIfNeeded();
    }
    for (const product of productMap.values()) {
      const docId = String(product.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!docId) continue;
      batch.set(db.collection('products').doc(docId), stripUndefined(product), { merge: true });
      ops += 1;
      await commitIfNeeded();
    }
    for (const customer of customerMap.values()) {
      const docId = String(customer.id || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!docId) continue;
      batch.set(db.collection('customers').doc(docId), stripUndefined(customer), { merge: true });
      ops += 1;
      await commitIfNeeded();
    }
    await commitIfNeeded(true);
    console.log('Reconciliation complete — zero deletions performed.');
  }
}

run().catch((err) => {
  console.error('Backup/Reconcile script error:', err);
  process.exit(1);
});
