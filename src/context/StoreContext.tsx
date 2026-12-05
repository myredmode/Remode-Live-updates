import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useIpGeolocation } from '../hooks/useIpGeolocation';
import { deleteSavedUploadedImage } from '../utils/userUploadedImages';
import { getOrderAwbNumber, hasRealDelhiveryAwb } from '../utils/barcode128';
import {
  getAdminSessionToken,
  setAdminSessionToken,
  clearAdminSessionToken,
  getAdminAuthHeaders as buildAdminAuthHeaders,
  setCustomerSessionToken,
  clearCustomerSessionToken,
  getCustomerAuthHeaders,
  refreshAdminSession,
  verifyAdminSession,
  adminFetch,
  readRememberedAdminUsername,
  writeRememberedAdminUsername,
  broadcastAdminAuthEvent,
  subscribeAdminAuthChannel,
  safeLocalGet,
  safeLocalSet,
  safeLocalRemove,
  safeSessionGet,
  safeSessionSet,
  safeSessionRemove,
  type AdminSessionMeta,
  type AdminSessionExpiredReason,
} from '../utils/authSession';
import {
  Product,
  Category,
  Subcategory,
  HeroBanner,
  Blog,
  Order,
  OrderItem,
  StoreSettings,
  CartItem,
  AddedItemInfo,
  CustomerAddress,
  ContactMessage,
  UserProfile,
  CourierOption,
  ShipmozoCourierOption,
  Coupon,
  InventoryLogEntry,
  AuditLogEntry,
  AdminUser,
  AdminRole,
  ReturnRequest,
  ReturnStatus,
  DelhiverySettings,
  ShippingChannelConfig,
  PaymentGatewayConfig,
  WhatsAppSettings,
  OrderStatus,
  MenuHighlightItem,
  SmsIntegrationSettings,
} from '../types';
import {
  INITIAL_PRODUCTS,
  INITIAL_CATEGORIES,
  INITIAL_BANNERS,
  INITIAL_ORDERS,
  INITIAL_BLOGS,
  INITIAL_SETTINGS,
} from '../data/initialData';
import { calculateOrderParcel, sanitizeOrderForCustomer } from '../utils/packaging';
import { logAdminActivity } from '../utils/activityLogger';
import { idbGet, idbSet } from '../utils/indexedDb';
import { db } from '../firebase';
import { isOrderModifiableBeforeDispatch, normalizeIndianPhone } from '../utils/orderModification';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  deleteDoc,
  deleteField,
  onSnapshot,
  arrayUnion,
  arrayRemove,
  runTransaction,
} from 'firebase/firestore';
import { recordFirestoreAuditLog } from '../utils/auditLogger';

function cleanForFirestore(obj: any): any {
  if (obj === null || obj === undefined) return null;
  if (Array.isArray(obj)) return obj.map(cleanForFirestore);
  if (typeof obj === 'object') {
    const res: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) {
        res[k] = cleanForFirestore(v);
      }
    }
    return res;
  }
  return obj;
}

function isPlaceholderIntegrationCredential(val?: string): boolean {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return (
    lower.includes('paypal_sandbox_export') ||
    trimmed.includes('EAAG9xxxxxxx') ||
    trimmed === 'de52f7425345a44f9e6f89fc01e86d942554a302' ||
    trimmed === 'Asrb0WLHUFBi3iEU3FK1DfiN'
  );
}

function cleanIntegrationCredential(val?: string): string {
  if (!val || typeof val !== 'string') return '';
  if (isPlaceholderIntegrationCredential(val)) return '';
  return val.trim();
}

function mergeIntegrationSettingsPreservingSecrets(
  prev: StoreSettings,
  incoming: Partial<StoreSettings>
): StoreSettings {
  const merged: StoreSettings = {
    ...prev,
    ...incoming,
  } as StoreSettings;

  // Deletion lists (authoritative when supplied)
  const deletedPaymentIds: string[] = Array.isArray(incoming.deletedPaymentGatewayIds)
    ? incoming.deletedPaymentGatewayIds
    : Array.isArray(prev.deletedPaymentGatewayIds)
    ? prev.deletedPaymentGatewayIds
    : [];
  const deletedShippingIds: string[] = Array.isArray(incoming.deletedShippingChannelIds)
    ? incoming.deletedShippingChannelIds
    : Array.isArray(prev.deletedShippingChannelIds)
    ? prev.deletedShippingChannelIds
    : [];
  const deletedSmsIds: string[] = Array.isArray(incoming.deletedSmsGatewayIds)
    ? incoming.deletedSmsGatewayIds
    : Array.isArray(prev.deletedSmsGatewayIds)
    ? prev.deletedSmsGatewayIds
    : [];

  merged.deletedPaymentGatewayIds = deletedPaymentIds;
  merged.deletedShippingChannelIds = deletedShippingIds;
  merged.deletedSmsGatewayIds = deletedSmsIds;

  // Preserve explicit empty active IDs (deactivated / deleted state)
  if (incoming.activePaymentGatewayId !== undefined) {
    merged.activePaymentGatewayId = incoming.activePaymentGatewayId;
  }
  if (incoming.activeInternationalGatewayId !== undefined) {
    merged.activeInternationalGatewayId = incoming.activeInternationalGatewayId;
  }
  if (incoming.activeShippingChannelId !== undefined) {
    merged.activeShippingChannelId = incoming.activeShippingChannelId;
  }

  // 1. Preserve Razorpay secrets & scrub placeholders
  if (incoming.razorpaySettings || prev.razorpaySettings) {
    const incRzp = incoming.razorpaySettings;
    const prevRzp = prev.razorpaySettings;
    const nextKeyId = cleanIntegrationCredential(incRzp?.keyId) || cleanIntegrationCredential(prevRzp?.keyId);
    const nextKeySecret = cleanIntegrationCredential(incRzp?.keySecret) || cleanIntegrationCredential(prevRzp?.keySecret);
    merged.razorpaySettings = {
      ...(prevRzp || { enabled: true, keyId: '', keySecret: '', merchantName: 'REDMODE', themeColor: '#111827', mode: 'live' }),
      ...(incRzp || {}),
      keyId: nextKeyId,
      keySecret: nextKeySecret,
    };
  }

  // 2. Preserve Payment Gateways secrets & respect deletions (including deleting down to [])
  if (Array.isArray(incoming.paymentGateways)) {
    const prevList = Array.isArray(prev.paymentGateways) ? prev.paymentGateways : [];
    merged.paymentGateways = incoming.paymentGateways
      .filter((incGw) => incGw && !deletedPaymentIds.includes(incGw.id))
      .map((incGw) => {
        const prevGw = prevList.find((g) => g.id === incGw.id) || prevList.find((g) => g.provider === incGw.provider);
        const cleanIncKey = cleanIntegrationCredential(incGw.apiKey);
        const cleanPrevKey = cleanIntegrationCredential(prevGw?.apiKey);
        const cleanIncSecret = cleanIntegrationCredential(incGw.apiSecret);
        const cleanPrevSecret = cleanIntegrationCredential(prevGw?.apiSecret);
        const cleanIncWebhook = cleanIntegrationCredential(incGw.webhookSecret);
        const cleanPrevWebhook = cleanIntegrationCredential(prevGw?.webhookSecret);

        return {
          ...incGw,
          apiKey: cleanIncKey || cleanPrevKey,
          apiSecret: cleanIncSecret || cleanPrevSecret,
          webhookSecret: cleanIncWebhook || cleanPrevWebhook,
        };
      });
    const hasRazorpay = merged.paymentGateways.some((g) => g.provider === 'razorpay');
    if (!hasRazorpay && merged.razorpaySettings) {
      merged.razorpaySettings = { ...merged.razorpaySettings, enabled: false, keyId: '', keySecret: '' };
    }
  } else if (Array.isArray(prev.paymentGateways)) {
    merged.paymentGateways = prev.paymentGateways
      .filter((g) => g && !deletedPaymentIds.includes(g.id))
      .map((g) => ({
        ...g,
        apiKey: cleanIntegrationCredential(g.apiKey),
        apiSecret: cleanIntegrationCredential(g.apiSecret),
        webhookSecret: cleanIntegrationCredential(g.webhookSecret),
      }));
  }

  // 3. Preserve Delhivery API token & scrub placeholders
  if (incoming.delhiverySettings || prev.delhiverySettings) {
    const incDel = incoming.delhiverySettings;
    const prevDel = prev.delhiverySettings;
    const nextToken = cleanIntegrationCredential(incDel?.apiToken) || cleanIntegrationCredential(prevDel?.apiToken);
    merged.delhiverySettings = {
      ...(prevDel || {
        enabled: true,
        apiToken: '',
        clientName: 'Redmode',
        warehouseName: 'REDMODE B2C',
        pickupPincode: '250002',
        pickupAddress: '1807 Zakir Hussain Colony, Meerut, Uttar Pradesh, 250002, India',
        pickupPhone: '7302797464',
        environment: 'production',
        defaultShippingMode: 'Surface',
        autoGenerateLabel: true,
        codRemittanceCycle: 'T+2',
      }),
      ...(incDel || {}),
      apiToken: nextToken,
    };
  }

  // 4. Preserve Shipping Channels secrets & respect deletions (including deleting down to [])
  if (Array.isArray(incoming.shippingChannels)) {
    const prevChannels = Array.isArray(prev.shippingChannels) ? prev.shippingChannels : [];
    merged.shippingChannels = incoming.shippingChannels
      .filter((incCh) => incCh && !deletedShippingIds.includes(incCh.id))
      .map((incCh) => {
        const prevCh = prevChannels.find((c) => c.id === incCh.id) || prevChannels.find((c) => c.provider === incCh.provider);
        const nextKey = cleanIntegrationCredential(incCh.apiKey) || cleanIntegrationCredential(prevCh?.apiKey);
        const nextSecret = cleanIntegrationCredential(incCh.apiSecret) || cleanIntegrationCredential(prevCh?.apiSecret);
        return {
          ...incCh,
          apiKey: nextKey,
          apiSecret: nextSecret,
        };
      });
    if (deletedShippingIds.includes('delhivery') && merged.delhiverySettings) {
      merged.delhiverySettings = { ...merged.delhiverySettings, enabled: false, apiToken: '' };
    }
  } else if (Array.isArray(prev.shippingChannels)) {
    merged.shippingChannels = prev.shippingChannels.filter((c) => c && !deletedShippingIds.includes(c.id));
  }

  // 5. Preserve WhatsApp access token (or keep cleared if deleted)
  if (incoming.whatsappIntegrationDeleted) {
    merged.whatsappIntegrationDeleted = true;
    merged.whatsappSettings = {
      ...(prev.whatsappSettings || INITIAL_SETTINGS.whatsappSettings!),
      ...(incoming.whatsappSettings || {}),
      enabled: false,
      accessToken: '',
      phoneNumberId: '',
      wabaId: '',
      phoneNumber: '',
      webhookVerifyToken: '',
    };
  } else if (incoming.whatsappSettings || prev.whatsappSettings) {
    const incWa = incoming.whatsappSettings;
    const prevWa = prev.whatsappSettings;
    const nextToken = cleanIntegrationCredential(incWa?.accessToken) || cleanIntegrationCredential(prevWa?.accessToken);
    merged.whatsappSettings = {
      ...(prevWa || INITIAL_SETTINGS.whatsappSettings!),
      ...(incWa || {}),
      accessToken: nextToken,
    };
  }

  // 6. Preserve SMS gateways secrets & respect deletedSmsGatewayIds
  if (incoming.smsSettings && Array.isArray(incoming.smsSettings.gateways)) {
    const prevGateways = Array.isArray(prev.smsSettings?.gateways) ? prev.smsSettings!.gateways : [];
    merged.smsSettings = {
      ...(prev.smsSettings || INITIAL_SETTINGS.smsSettings!),
      ...incoming.smsSettings,
      gateways: incoming.smsSettings.gateways
        .filter((incGw) => incGw && !deletedSmsIds.includes(incGw.id))
        .map((incGw) => {
          const prevGw = prevGateways.find((g) => g.id === incGw.id || g.provider === incGw.provider);
          return {
            ...incGw,
            apiKey: cleanIntegrationCredential(incGw.apiKey) || cleanIntegrationCredential(prevGw?.apiKey),
            accessToken: cleanIntegrationCredential(incGw.accessToken) || cleanIntegrationCredential(prevGw?.accessToken),
          };
        }),
    };
  } else if (prev.smsSettings && Array.isArray(prev.smsSettings.gateways)) {
    merged.smsSettings = {
      ...prev.smsSettings,
      gateways: prev.smsSettings.gateways.filter((g) => g && !deletedSmsIds.includes(g.id)),
    };
  }

  return merged;
}

function getAdminAuthToken(): string {
  return getAdminSessionToken();
}

async function syncIntegrationsToServer(
  settingsObj: Partial<StoreSettings>
): Promise<{ success: boolean; error?: string }> {
  const adminToken = getAdminAuthToken();
  if (!adminToken) return { success: true };
  try {
    const res = await fetch('/api/admin/integrations-config', {
      method: 'POST',
      headers: buildAdminAuthHeaders(true),
      credentials: 'include',
      body: JSON.stringify({
        paymentGateways: settingsObj.paymentGateways,
        activePaymentGatewayId: settingsObj.activePaymentGatewayId,
        activeInternationalGatewayId: settingsObj.activeInternationalGatewayId,
        deletedPaymentGatewayIds: settingsObj.deletedPaymentGatewayIds,
        razorpaySettings: settingsObj.razorpaySettings,
        shippingChannels: settingsObj.shippingChannels,
        activeShippingChannelId: settingsObj.activeShippingChannelId,
        deletedShippingChannelIds: settingsObj.deletedShippingChannelIds,
        delhiverySettings: settingsObj.delhiverySettings,
        whatsappSettings: settingsObj.whatsappSettings,
        whatsappIntegrationDeleted: settingsObj.whatsappIntegrationDeleted,
        smsSettings: settingsObj.smsSettings,
        deletedSmsGatewayIds: settingsObj.deletedSmsGatewayIds,
      }),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.success === false) {
      return {
        success: false,
        error: data?.message || `Failed to save settings (HTTP ${res.status}).`,
      };
    }
    return { success: true };
  } catch (err: any) {
    return {
      success: false,
      error: err?.message || 'Network error while saving configuration.',
    };
  }
}

/**
 * Strips private API secrets and admin passwords before persisting storefront settings
 * to the public `settings/store_settings` document so client reads never leak secrets
 * and `hasNoExposedSecrets` in `firestore.rules` is strictly satisfied.
 */
function sanitizeSettingsForPublicFirestore(raw: Partial<StoreSettings>): Record<string, any> {
  const copy: any = cleanForFirestore(raw) || {};
  // Actively delete legacy forbidden top-level secret fields in Firestore so merge:true always passes hasNoExposedSecrets
  copy.adminPassword = deleteField();
  copy.razorpayKeySecret = deleteField();
  copy.paypalClientSecret = deleteField();
  copy.delhiveryApiToken = deleteField();
  copy.twoFactorApiKey = deleteField();
  copy.whatsappAccessToken = deleteField();

  if (copy.razorpaySettings && typeof copy.razorpaySettings === 'object') {
    copy.razorpaySettings = {
      ...copy.razorpaySettings,
      keyId: cleanIntegrationCredential(copy.razorpaySettings.keyId),
      keySecret: '',
    };
  }
  if (copy.delhiverySettings && typeof copy.delhiverySettings === 'object') {
    copy.delhiverySettings = { ...copy.delhiverySettings, apiToken: '' };
  }
  if (copy.whatsappSettings && typeof copy.whatsappSettings === 'object') {
    copy.whatsappSettings = { ...copy.whatsappSettings, accessToken: '' };
  }
  if (Array.isArray(copy.paymentGateways)) {
    copy.paymentGateways = copy.paymentGateways.map((g: any) => ({
      ...g,
      apiKey: cleanIntegrationCredential(g.apiKey),
      apiSecret: '',
      webhookSecret: '',
    }));
  }
  if (Array.isArray(copy.shippingChannels)) {
    copy.shippingChannels = copy.shippingChannels.map((c: any) => ({
      ...c,
      apiKey: '',
      apiSecret: '',
    }));
  }
  if (copy.smsSettings && Array.isArray(copy.smsSettings.gateways)) {
    copy.smsSettings = {
      ...copy.smsSettings,
      gateways: copy.smsSettings.gateways.map((g: any) => ({
        ...g,
        apiKey: '',
        accessToken: '',
      })),
    };
  }
  return copy;
}

function toIsoTimestamp(val: any): string | undefined {
  if (!val) return undefined;
  if (typeof val === 'string') return val;
  if (typeof val?.toDate === 'function') {
    try {
      return val.toDate().toISOString();
    } catch {}
  }
  if (typeof val?.seconds === 'number') {
    return new Date(val.seconds * 1000).toISOString();
  }
  return undefined;
}

/**
 * Deduplicates product images before saving to Cloud Firestore so the document
 * never exceeds Firestore's 1,048,576-byte (1 MB) limit even with multiple base64 photos.
 */
function isRealUploadedImage(u?: string): boolean {
  if (!u || typeof u !== 'string') return false;
  if (u.startsWith('data:image/')) return true;
  if (u.includes('images.unsplash.com') || u.startsWith('/uploads/')) return false;
  return u.startsWith('http://') || u.startsWith('https://');
}

function productHasRealImage(p?: Partial<Product>): boolean {
  if (!p) return false;
  if (isRealUploadedImage(p.mainImage)) return true;
  if (Array.isArray(p.images) && p.images.some((u) => isRealUploadedImage(u))) return true;
  if (
    Array.isArray(p.colorOptions) &&
    p.colorOptions.some(
      (co) => isRealUploadedImage(co?.image) || (Array.isArray(co?.images) && co.images.some((u) => isRealUploadedImage(u)))
    )
  ) {
    return true;
  }
  return false;
}

function collectAllProductImageUrls(p?: Partial<Product>): string[] {
  if (!p) return [];
  const urls = new Set<string>();
  if (p.mainImage && typeof p.mainImage === 'string') urls.add(p.mainImage);
  if (Array.isArray(p.images)) {
    p.images.forEach((u) => {
      if (u && typeof u === 'string') urls.add(u);
    });
  }
  if (Array.isArray(p.colorOptions)) {
    p.colorOptions.forEach((co) => {
      if (co?.image && typeof co.image === 'string') urls.add(co.image);
      if (Array.isArray(co?.images)) {
        co.images.forEach((u) => {
          if (u && typeof u === 'string') urls.add(u);
        });
      }
    });
  }
  return Array.from(urls);
}

function productHasFakePlaceholderOnly(p?: Partial<Product>): boolean {
  if (!p || productHasRealImage(p)) return false;
  const urls = collectAllProductImageUrls(p);
  return urls.some((u) => u.includes('images.unsplash.com') || u.startsWith('/uploads/'));
}

async function compressSingleDataUrl(dataUrl: string, maxChars = 85000): Promise<string> {
  if (!dataUrl || !dataUrl.startsWith('data:image/') || dataUrl.length <= maxChars) {
    return dataUrl;
  }
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return dataUrl;
  }
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const MAX_W = 640;
        const MAX_H = 850;
        let w = img.width || 640;
        let h = img.height || 850;
        if (w > MAX_W || h > MAX_H) {
          const ratio = Math.min(MAX_W / w, MAX_H / h);
          w = Math.round(w * ratio);
          h = Math.round(h * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          let out = canvas.toDataURL('image/jpeg', 0.56);
          if (out.length > maxChars) {
            out = canvas.toDataURL('image/jpeg', 0.42);
          }
          resolve(out);
          return;
        }
      } catch {}
      resolve(dataUrl);
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

async function ensureCompactProductForFirestore(product: Product): Promise<Product> {
  const cache = new Map<string, string>();
  const compactUrl = async (u?: string): Promise<string> => {
    if (!u || typeof u !== 'string') return '';
    if (cache.has(u)) return cache.get(u)!;
    const res = await compressSingleDataUrl(u);
    cache.set(u, res);
    return res;
  };

  const mainImage = await compactUrl(product.mainImage);
  const images = Array.isArray(product.images)
    ? (await Promise.all(product.images.map((u) => compactUrl(u)))).filter(Boolean)
    : [];
  const colorOptions = Array.isArray(product.colorOptions)
    ? await Promise.all(
        product.colorOptions.map(async (co) => ({
          ...co,
          image: await compactUrl(co.image),
          images: Array.isArray(co.images)
            ? (await Promise.all(co.images.map((u) => compactUrl(u)))).filter(Boolean)
            : [],
        }))
      )
    : product.colorOptions;

  return {
    ...product,
    mainImage,
    images,
    colorOptions,
  };
}

function prepareProductForFirestore(product: Product): Record<string, any> {
  const allCandidateUrls: string[] = [];
  const pushUnique = (u?: string) => {
    if (u && typeof u === 'string' && !u.startsWith('__img_ref:') && !allCandidateUrls.includes(u)) {
      allCandidateUrls.push(u);
    }
  };

  // Prioritize mainImage and each color's primary image first
  pushUnique(product.mainImage);
  if (Array.isArray(product.colorOptions)) {
    product.colorOptions.forEach((co) => pushUnique(co?.image));
  }
  if (Array.isArray(product.images)) {
    product.images.forEach((u) => pushUnique(u));
  }
  if (Array.isArray(product.colorOptions)) {
    product.colorOptions.forEach((co) => {
      if (Array.isArray(co?.images)) {
        co.images.forEach((u) => pushUnique(u));
      }
    });
  }

  // If real uploaded images exist, strip out any leftover Unsplash / ephemeral /uploads/ URLs
  const hasReal = allCandidateUrls.some((u) => isRealUploadedImage(u));
  const priorityUrls = hasReal
    ? allCandidateUrls.filter((u) => isRealUploadedImage(u))
    : allCandidateUrls;

  // Cap total base64 image payload at ~720KB so total Firestore document stays safely below 1MB
  const MAX_IMAGE_CHARS = 720000;
  const allowedImages: string[] = [];
  let charBudget = 0;

  for (const url of priorityUrls) {
    const len = url.length;
    if (allowedImages.length === 0 || charBudget + len <= MAX_IMAGE_CHARS) {
      allowedImages.push(url);
      charBudget += len;
    }
  }

  const toRefOrUrl = (url?: string): string => {
    if (!url || typeof url !== 'string') return '';
    const idx = allowedImages.indexOf(url);
    if (idx >= 0) {
      return url.startsWith('data:image/') ? `__img_ref:${idx}` : url;
    }
    return allowedImages[0] ? (allowedImages[0].startsWith('data:image/') ? '__img_ref:0' : allowedImages[0]) : '';
  };

  const dedupedColorOptions = Array.isArray(product.colorOptions)
    ? product.colorOptions.map((co) => {
        const rawImgs = Array.isArray(co.images) && co.images.length > 0 ? co.images : co.image ? [co.image] : [];
        const cleanRawImgs = hasReal ? rawImgs.filter((u) => isRealUploadedImage(u)) : rawImgs;
        const mappedImgs = Array.from(
          new Set(
            cleanRawImgs
              .filter((u) => u && (allowedImages.includes(u) || !u.startsWith('data:image/')))
              .map((u) => toRefOrUrl(u))
              .filter(Boolean)
          )
        );
        const primaryCandidate =
          hasReal && !isRealUploadedImage(co.image)
            ? cleanRawImgs[0] || allowedImages[0]
            : co.image || cleanRawImgs[0] || product.mainImage;
        return {
          ...co,
          image: toRefOrUrl(primaryCandidate),
          images: mappedImgs.length > 0 ? mappedImgs : allowedImages[0] ? [toRefOrUrl(allowedImages[0])] : [],
        };
      })
    : [];

  const mainCandidate =
    hasReal && !isRealUploadedImage(product.mainImage)
      ? allowedImages[0] || ''
      : product.mainImage || allowedImages[0] || '';

  return cleanForFirestore({
    ...product,
    published: product.published !== false,
    inStock: product.inStock !== false,
    mainImage: toRefOrUrl(mainCandidate),
    images: allowedImages,
    colorOptions: dedupedColorOptions,
    createdAt: toIsoTimestamp(product.createdAt) || new Date().toISOString(),
    updatedAt: toIsoTimestamp(product.updatedAt) || new Date().toISOString(),
  });
}

/**
 * Rehydrates any `__img_ref:N` tokens back to their full image URLs when reading from Firestore.
 */
function rehydrateProductFromFirestore(raw: Partial<Product>): Partial<Product> {
  if (!raw || typeof raw !== 'object') return raw;
  const imgPool = Array.isArray(raw.images) ? raw.images : [];
  const resolveRef = (val?: string): string => {
    if (!val || typeof val !== 'string') return '';
    if (val.startsWith('__img_ref:')) {
      const idx = parseInt(val.replace('__img_ref:', ''), 10);
      if (!isNaN(idx) && imgPool[idx]) return imgPool[idx];
      return imgPool[0] || '';
    }
    return val;
  };

  const resolvedImages = imgPool.map((u) => resolveRef(u)).filter(Boolean);
  const resolvedMain = resolveRef(raw.mainImage) || resolvedImages[0] || '';
  const resolvedColors = Array.isArray(raw.colorOptions)
    ? raw.colorOptions.map((co) => {
        const coPrimary = resolveRef(co.image) || resolvedMain;
        const coGallery = Array.isArray(co.images)
          ? co.images.map((u) => resolveRef(u)).filter(Boolean)
          : coPrimary
          ? [coPrimary]
          : [];
        return {
          ...co,
          image: coPrimary,
          images: coGallery.length > 0 ? coGallery : coPrimary ? [coPrimary] : [],
        };
      })
    : raw.colorOptions;

  return {
    ...raw,
    mainImage: resolvedMain,
    images: resolvedImages.length > 0 ? resolvedImages : resolvedMain ? [resolvedMain] : [],
    colorOptions: resolvedColors,
    createdAt: toIsoTimestamp(raw.createdAt) || raw.createdAt,
    updatedAt: toIsoTimestamp(raw.updatedAt) || raw.updatedAt,
  };
}

export type ActiveView =
  | 'home'
  | 'all-products'
  | 'catalogue'
  | 'product-detail'
  | 'cart'
  | 'checkout'
  | 'order-success'
  | 'contact-us'
  | 'contact'
  | 'track-order'
  | 'blogs'
  | 'blog-detail'
  | 'account'
  | 'admin'
  | 'wishlist'
  | 'search'
  | 'privacy-policy'
  | 'terms-conditions'
  | 'cancellation-policy'
  | 'shipping-delivery'
  | 'returns-exchange'
  | 'stitching-services'
  | 'size-guide'
  | 'faqs';

export type AdminTab =
  | 'dashboard'
  // Catalog
  | 'products'
  | 'categories'
  | 'collections'
  | 'inventory'
  | 'inventory-low'
  // Orders
  | 'orders'
  | 'orders-cod'
  | 'orders-pending'
  | 'orders-confirmed'
  | 'orders-processing'
  | 'orders-ready-to-ship'
  | 'orders-shipped'
  | 'orders-delivered'
  | 'orders-cancelled'
  | 'orders-returns'
  // Shipping
  | 'shipments'
  | 'shipping-rates'
  | 'shipmozo'
  // Customers
  | 'customers'
  | 'customer-orders'
  // Marketing
  | 'coupons'
  | 'banners'
  | 'campaigns'
  | 'marketing-intelligence'
  // Content
  | 'content-homepage'
  | 'blogs'
  // Analytics
  | 'analytics-sales'
  | 'analytics-products'
  | 'analytics-customers'
  | 'analytics-inventory'
  // Settings
  | 'settings'
  | 'settings-store'
  | 'settings-payment'
  | 'settings-shipping'
  | 'settings-admin'
  | 'settings-roles'
  | 'settings-audit'
  // Legacy / extra
  | 'catalogue'
  | 'inquiries';

interface StoreContextType {
  // Navigation
  activeView: ActiveView;
  setActiveView: (view: ActiveView) => void;
  selectedProductId: string | null;
  setSelectedProductId: (id: string | null) => void;
  selectedProductColor: string | null;
  setSelectedProductColor: (color: string | null) => void;
  openProductDetail: (productId: string, initialColor?: string) => void;
  selectedBlogId: string | null;
  setSelectedBlogId: (id: string | null) => void;
  adminTab: AdminTab;
  setAdminTab: (tab: AdminTab) => void;
  selectedCategorySlug: string | null;
  setSelectedCategorySlug: (slug: string | null) => void;
  selectedSubcategorySlug: string | null;
  setSelectedSubcategorySlug: (slug: string | null) => void;
  subcategoriesShowcaseCategorySlug: string | null;
  setSubcategoriesShowcaseCategorySlug: (slug: string | null) => void;
  goBack: () => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;

  // Data
  products: Product[];
  categories: Category[];
  banners: HeroBanner[];
  blogs: Blog[];
  orders: Order[];
  settings: StoreSettings;
  contactMessages: ContactMessage[];

  // Cart & Wishlist
  cart: CartItem[];
  wishlist: string[];
  isCartOpen: boolean;
  setIsCartOpen: (open: boolean) => void;
  lastAddedItem: AddedItemInfo | null;
  setLastAddedItem: (item: AddedItemInfo | null) => void;
  cartDrawerView: 'added-notification' | 'full-cart';
  setCartDrawerView: (view: 'added-notification' | 'full-cart') => void;
  isSearchOpen: boolean;
  setIsSearchOpen: (open: boolean) => void;
  isLoginOpen: boolean;
  setIsLoginOpen: (open: boolean) => void;
  addToCart: (
    product: Product,
    size?: string,
    quantity?: number,
    color?: string,
    colorImage?: string
  ) => { success: boolean; message: string };
  removeFromCart: (productId: string, size: string, color?: string) => void;
  updateCartQuantity: (
    productId: string,
    size: string,
    quantity: number,
    color?: string
  ) => void;
  clearCart: () => void;
  toggleWishlist: (productId: string) => void;
  clearWishlist: () => void;

  // Geolocation & Multi-Currency Localization
  userCountry: string;
  userCountryCode: string;
  currency: 'INR' | 'USD';
  currencySymbol: '₹' | '$';
  isDomesticIndia: boolean;
  isLoadingGeo: boolean;
  exchangeRate: number;
  setCurrency: (currency: 'INR' | 'USD') => void;
  setUserCountry: (country: string, code?: string) => void;
  formatPrice: (amountInInr: number) => string;
  convertPrice: (amountInInr: number) => number;

  // Calculations
  cartSubtotal: number;
  autoDiscountAmount: number;
  isAutoDiscountApplied: boolean;
  appliedCoupon: Coupon | null;
  couponDiscountAmount: number;
  applyCoupon: (code: string) => { success: boolean; message: string };
  removeCoupon: () => void;
  cartGstAmount: number;
  deliveryFee: number;
  cartTotalAmount: number;

  // Checkout & Orders
  lastConfirmedOrder: Order | null;
  placeOrder: (
    customer: CustomerAddress,
    paymentMode: 'COD' | 'Prepaid',
    paymentStatus: 'Paid' | 'Pending',
    paymentDetails?: {
      razorpayPaymentId?: string;
      razorpayOrderId?: string;
      razorpaySignature?: string;
    }
  ) => Order;
  trackOrder: (orderId: string) => Order | undefined;

  // Customer Contact, Auth, Profile & Self-Service
  submitContactForm: (name: string, mobile: string, email: string, message: string) => void;
  submitStockNotification: (
    productId: string,
    productName: string,
    size: string,
    color?: string,
    contact?: string
  ) => Promise<boolean>;
  inquiries: ContactMessage[];
  userProfile: UserProfile;
  loginUser: (
    mobileOrEmail: string | { name?: string; mobile?: string; email?: string; savedForThisDevice?: boolean },
    name?: string
  ) => void;
  logoutUser: () => void;
  updateUserProfile: (updates: { name?: string; email?: string; mobileOrEmail?: string }) => void;
  saveCustomerAddress: (address: CustomerAddress, index?: number) => void;
  deleteCustomerAddress: (index: number) => void;
  cancelCustomerOrder: (orderId: string, reason?: string) => { success: boolean; message: string };
  updateCustomerOrderBeforeDispatch: (
    orderId: string,
    updates: {
      customer?: Partial<CustomerAddress>;
      items?: Array<{ index: number; size: string; color?: string; image?: string }>;
    },
    requesterMobile?: string
  ) => Promise<{ success: boolean; message: string; order?: Order }>;
  submitCustomerReturnRequest: (data: {
    orderId: string;
    productName: string;
    productImage?: string;
    size: string;
    quantity: number;
    reason: string;
    refundAmount: number;
  }) => { success: boolean; message: string; returnRequest?: ReturnRequest };
  markReviewHelpful: (productId: string, reviewId: string) => void;

  // Admin Actions
  addProduct: (product: Omit<Product, 'id' | 'views' | 'salesCount' | 'createdAt'>) => void;
  updateProduct: (id: string, product: Partial<Product>) => void;
  deleteProduct: (id: string) => void;
  togglePublishProduct: (id: string) => void;

  addCategory: (nameOrCategory: string | Partial<Category>, categoryData?: Partial<Category>) => Promise<boolean> | void;
  updateCategory: (categoryOrId: Category | string, partialData?: Partial<Category>) => Promise<boolean> | void;
  deleteCategory: (id: string) => void;
  reorderCategories: (newOrderedCategories: Category[]) => Promise<boolean> | void;
  addSubcategory: (categoryId: string, subcategory: Omit<Subcategory, 'id'> | Subcategory) => void;
  deleteSubcategory: (categoryId: string, subcategoryId: string) => void;
  addSubSubcategory: (categoryId: string, subcategoryId: string, subSub: Omit<Subcategory, 'id'> | Subcategory | string) => void;
  deleteSubSubcategory: (categoryId: string, subcategoryId: string, subSubId: string) => void;
  syncCategoriesToCloud: () => Promise<{ success: boolean; count: number }>;

  addBanner: (banner: Omit<HeroBanner, 'id'>) => void;
  updateBanner: (banner: HeroBanner) => void;
  deleteBanner: (id: string) => void;

  addBlog: (blog: Omit<Blog, 'id' | 'createdAt'>) => void;
  updateBlog: (blog: Blog) => void;
  deleteBlog: (id: string) => void;

  // Marketing & Coupons
  coupons: Coupon[];
  addCoupon: (coupon: Omit<Coupon, 'id' | 'usedCount'>) => void;
  updateCoupon: (id: string, coupon: Partial<Coupon>) => void;
  deleteCoupon: (id: string) => void;
  toggleCouponActive: (id: string) => void;

  updateOrderStatus: (orderId: string, status: Order['orderStatus']) => void;
  updateOrderPaymentStatus: (orderId: string, paymentStatus: Order['paymentStatus']) => void;
  updateCodVerificationStatus: (
    orderId: string,
    status: 'UNVERIFIED' | 'CONFIRMED' | 'REJECTED',
    verifiedBy?: string
  ) => void;
  confirmCustomerOrder: (
    orderId: string,
    method?: 'WhatsApp Reply' | 'Phone Call' | 'Admin Desk'
  ) => void;
  confirmOrderManually: (
    orderId: string,
    note?: string,
    confirmationSource?: Order['confirmationSource']
  ) => Promise<{ success: boolean; alreadyConfirmed?: boolean; order?: Order; awb?: string; message: string }>;
  confirmOrdersBulk: (
    orderIds: string[],
    note?: string,
    confirmationSource?: Order['confirmationSource']
  ) => Promise<{
    success: boolean;
    confirmedCount: number;
    alreadyConfirmedCount: number;
    awbGeneratedCount: number;
    failedCount: number;
    message: string;
  }>;
  cancelOrderAtomically: (
    orderId: string,
    reason?: string,
    cancellationCategory?: Order['cancellationCategory']
  ) => Promise<{ success: boolean; alreadyCancelled?: boolean; order?: Order; message: string }>;
  generateShippingLabelAndMoveToRtd: (
    orderId: string
  ) => Promise<{ success: boolean; alreadyLabeled?: boolean; order?: Order; awb?: string; message: string }>;
  generateShippingLabelsBulk: (
    orderIds: string[]
  ) => Promise<{
    success: boolean;
    generatedCount: number;
    alreadyLabeledCount: number;
    failedCount: number;
    results?: Array<{ orderId: string; success: boolean; awb?: string; error?: string }>;
    message: string;
  }>;
  downloadBatchShippingLabels: (
    orderIds: string[]
  ) => Promise<{ success: boolean; count?: number; message: string }>;
  updateOrderRtdStatus: (
    orderId: string,
    updates: {
      packingStatus?: 'Unpacked' | 'Packed';
      dispatchStatus?: 'Awaiting Pickup Scan' | 'Pickup Scheduled' | 'Handed Over';
    }
  ) => Promise<{ success: boolean; order?: Order; message: string }>;
  runOrderLifecycleSync: () => Promise<{
    success: boolean;
    prepaidAutoConfirmed?: number;
    codAutoCancelled48h?: number;
    message: string;
  }>;
  runCourierTrackingSync: () => Promise<{
    success: boolean;
    checked?: number;
    movedToInTransit?: number;
    movedToCompleted?: number;
    message: string;
  }>;
  retryOrderWhatsApp: (
    orderId: string
  ) => Promise<{ success: boolean; order?: Order; message: string }>;
  markOrderForFollowUp: (
    orderId: string,
    flagged: boolean,
    reason?: string
  ) => Promise<{ success: boolean; order?: Order; message: string }>;
  refreshOrdersFromServer: () => Promise<void>;
  generateDelhiveryAwbForConfirmedOrder: (
    orderIdOrOrder: string | Order,
    mode?: 'Surface' | 'Express'
  ) => Promise<{ success: boolean; awb?: string; alreadyExists?: boolean; message: string }>;
  downloadShippingLabelForOrder: (
    orderId: string
  ) => Promise<{ success: boolean; transitionedToRtd: boolean; awb?: string; format?: string; message: string }>;
  bulkAcceptOrdersToRTD: (orderIds: string[]) => { successCount: number };
  bulkCancelOrders: (orderIds: string[], reason?: string) => { successCount: number };
  send23hReminder: (orderId: string) => void;
  triggerNightConfirmationNow: (orderId: string) => void;
  markLabelDownloaded: (orderId: string) => { transitionedToRtd: boolean; reason?: string };
  sendCustomerTrackingUpdate: (orderId: string) => void;
  sendDeliveredReviewRequest: (orderId: string) => void;
  updateOrderInternalNotes: (orderId: string, notes: string) => void;
  updateProductStock: (productId: string, sizeOrKey: string, newCount: number) => void;
  createShipmozoShipment: (orderId: string, courierName: string) => void;
  createDelhiveryShipment: (
    orderId: string,
    mode?: 'Surface' | 'Express'
  ) => { success: boolean; awb: string; courier: string; message: string };
  updateDelhiverySettings: (settings: Partial<DelhiverySettings>) => void;
  updateShippingChannels: (
    channels: ShippingChannelConfig[],
    activeChannelId?: string
  ) => Promise<{ success: boolean; error?: string }>;
  updatePaymentGateways: (
    gateways: PaymentGatewayConfig[],
    activeDomesticId?: string,
    activeInternationalId?: string
  ) => Promise<{ success: boolean; error?: string }>;
  updateWhatsAppSettings: (
    settings: Partial<WhatsAppSettings> & { __delete?: boolean }
  ) => Promise<{ success: boolean; error?: string }>;
  updateSmsSettings: (
    settings: Partial<SmsIntegrationSettings>
  ) => Promise<{ success: boolean; error?: string }>;

  // Shipmozo Official API Actions
  shipmozoConfigured: boolean;
  fetchAvailableCouriers: (
    order: Order,
    packageSpecs?: {
      weight_kg?: number;
      length_cm?: number;
      width_cm?: number;
      height_cm?: number;
    }
  ) => Promise<{
    configured: boolean;
    success: boolean;
    message: string;
    couriers: ShipmozoCourierOption[];
  }>;
  bookShipmozoOrder: (
    orderId: string,
    courierId: number | string,
    courierName: string,
    packageDetails?: {
      final_package_weight?: number;
      final_package_length?: number;
      final_package_width?: number;
      final_package_height?: number;
      estimated_shipping_cost?: number;
    }
  ) => Promise<{ success: boolean; message: string }>;
  updateOrderPackageSpecs: (
    orderId: string,
    specs: {
      final_package_weight?: number;
      final_package_length?: number;
      final_package_width?: number;
      final_package_height?: number;
      estimated_shipping_cost?: number;
      selected_courier_id?: number | string;
      selected_courier_name?: string;
    }
  ) => void;
  downloadOrderLabel: (awb: string) => void;
  downloadBulkLabels: (awbs: string[]) => Promise<{ success: boolean; message?: string }>;
  fetchLiveTracking: (awb: string) => Promise<any>;

  updateSettings: (newSettings: StoreSettings) => void;
  menuHighlights: MenuHighlightItem[];
  updateMenuHighlights: (newHighlights: MenuHighlightItem[]) => void;
  toggleMenuHighlight: (id: string) => void;
  addMenuHighlight: (newItem: Omit<MenuHighlightItem, 'id'>) => void;
  deleteMenuHighlight: (id: string) => void;
  resolveMessage: (id: string) => void;
  incrementProductViews: (productId: string) => void;

  // Admin Security & Authentication
  isAdminAuthenticated: boolean;
  isAdminAuthChecking: boolean;
  adminConnectionError: string | null;
  retryAdminSessionCheck: () => Promise<void>;
  adminSessionMeta: AdminSessionMeta | null;
  adminSessionWarningSeconds: number | null;
  continueAdminSession: () => Promise<boolean>;
  isAdminSessionExpired: boolean;
  adminSessionExpiredReason: AdminSessionExpiredReason | null;
  dismissAdminSessionExpired: () => void;
  expireAdminSession: (reason?: AdminSessionExpiredReason, notifyServerLogout?: boolean) => void;
  adminLogin: (
    username: string,
    password: string,
    saveDevice: boolean,
    trustDevice: boolean
  ) =>
    | Promise<{ success: boolean; message: string; needsInitialSetup?: boolean }>
    | { success: boolean; message: string; needsInitialSetup?: boolean };
  setupInitialAdminPassword: (
    password: string,
    confirmPassword: string,
    trustDevice?: boolean
  ) => Promise<{ success: boolean; message: string }>;
  adminGoogleLogin: (email?: string, idToken?: string) => Promise<void> | void;
  adminLogout: () => void;
  updateAdminPassword: (newPassword: string) => void;
  adminSavedCredentials: { username: string; password?: string; saved: boolean };
  setRememberedAdminUsername: (username: string, remember: boolean) => void;

  // Enterprise REDMODE Operating System Extensions
  inventoryLogs: InventoryLogEntry[];
  adjustProductStockWithReason: (
    productId: string,
    sizeOrKey: string,
    adjustment: number,
    reason: string
  ) => void;
  auditLogs: AuditLogEntry[];
  addAuditLog: (
    action: string,
    entity: AuditLogEntry['entity'],
    entityId: string,
    oldValue?: string,
    newValue?: string
  ) => void;
  returnsList: ReturnRequest[];
  updateReturnStatus: (
    returnId: string,
    status: ReturnStatus,
    resolutionNotes?: string
  ) => void;
  adminUsers: AdminUser[];
  currentAdminUser: AdminUser;
  switchAdminUser: (user: AdminUser) => void;
  addAdminUser: (data: {
    name: string;
    email: string;
    mobile?: string;
    password?: string;
    role: 'Listing Admin' | 'Label Admin' | 'Listing + Label Admin';
    permissions?: string[];
  }) => { success: boolean; message: string; user?: AdminUser };
  updateAdminUser: (
    id: string,
    updates: Partial<{
      name: string;
      email: string;
      mobile: string;
      role: 'Listing Admin' | 'Label Admin' | 'Listing + Label Admin';
      password?: string;
      permissions?: string[];
    }>
  ) => { success: boolean; message: string };
  toggleAdminUserStatus: (id: string) => { success: boolean; message: string };
  deleteAdminUser: (id: string) => { success: boolean; message: string };
  customerNotes: Record<string, string>;
  updateCustomerNote: (phoneOrId: string, note: string) => void;
  exportOrdersToCSV: (
    selectedOrders?: Order[],
    dateOptions?: {
      preset?: 'all' | 'today' | 'yesterday' | '7days' | '30days' | 'this_month' | 'last_month' | 'custom';
      startDate?: string;
      endDate?: string;
    }
  ) => { count: number; filename: string };

  // COD & Genuine RTO Rule Engine
  getCustomerCodEligibility: (phone: string) => { codAvailable: boolean; message: string };
  getCustomerPreviousRtoReason: (phone: string) => string | null;
  markOrderAsRto: (orderId: string, reason: string, courierRemarks?: string) => void;
  setCustomerCodOverride: (phone: string, allowed: boolean) => void;
  codOverrides: Record<string, boolean>;

  // Customer Mobile OTP Authentication (No password, no username, no guest)
  sendCustomerOtp: (mobile: string) => Promise<{ success: boolean; message: string; simulated?: boolean }>;
  verifyCustomerOtp: (mobile: string, otp: string, saveForThisDevice?: boolean) => Promise<{ success: boolean; message: string }> | { success: boolean; message: string };
}

const INITIAL_ADMIN_USERS: AdminUser[] = [
  {
    id: 'admin-super-1',
    name: 'Aamir',
    email: 'myredmode@gmail.com',
    mobile: '+91 73027 97464',
    role: 'Super Admin',
    status: 'active',
    lastLogin: new Date().toISOString(),
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'admin-staff-label',
    name: 'Rahul Sharma',
    email: 'rahul.shipping@redmode.in',
    mobile: '+91 98112 34567',
    role: 'Label Admin',
    status: 'active',
    lastLogin: new Date().toISOString(),
    createdAt: '2026-01-15T00:00:00.000Z',
  },
  {
    id: 'admin-staff-listing-only',
    name: 'Priya Nair',
    email: 'priya.listing@redmode.in',
    mobile: '+91 98334 56789',
    role: 'Listing Admin',
    status: 'active',
    lastLogin: new Date().toISOString(),
    createdAt: '2026-01-20T00:00:00.000Z',
  },
  {
    id: 'admin-staff-listing',
    name: 'Vikas Verma',
    email: 'vikas.catalog@redmode.in',
    mobile: '+91 98223 45678',
    role: 'Listing + Label Admin',
    status: 'active',
    lastLogin: new Date().toISOString(),
    createdAt: '2026-02-01T00:00:00.000Z',
  },
];

const INITIAL_AUDIT_LOGS: AuditLogEntry[] = [
  {
    id: 'aud-1',
    who: 'CEO / Founder',
    role: 'Super Admin',
    action: 'Order Confirmed',
    entity: 'Order',
    entityId: '#RM-1002',
    oldValue: 'COD Verification',
    newValue: 'Confirmed',
    timestamp: new Date(Date.now() - 3600000 * 3).toISOString(),
  },
  {
    id: 'aud-2',
    who: 'Rahul Verma',
    role: 'Order Manager',
    action: 'Shipment Booked via Shipmozo',
    entity: 'Shipment',
    entityId: '#RM-1001',
    oldValue: 'READY TO SHIP',
    newValue: 'BlueDart (AWB: 7892145610)',
    timestamp: new Date(Date.now() - 3600000 * 5).toISOString(),
  },
  {
    id: 'aud-3',
    who: 'Amit Patel',
    role: 'Inventory Manager',
    action: 'Stock Adjustment (+5)',
    entity: 'Inventory',
    entityId: 'prod-1 (Size M)',
    oldValue: '10',
    newValue: '15',
    timestamp: new Date(Date.now() - 86400000 * 2).toISOString(),
  },
];

const INITIAL_INVENTORY_LOGS: InventoryLogEntry[] = [
  {
    id: 'inv-1',
    productId: 'prod-1',
    productName: "RedMode Women's Cotton Kurti | Floral Printed A-Line",
    sku: 'RM-KRT-FLR-M',
    size: 'M',
    color: 'Red',
    previousStock: 10,
    adjustment: 5,
    newStock: 15,
    reason: 'Restock from Loom production batch #LM-402',
    adminUser: 'Amit Patel (Inventory Manager)',
    timestamp: new Date(Date.now() - 86400000 * 2).toISOString(),
  },
  {
    id: 'inv-2',
    productId: 'prod-2',
    productName: 'Chikankari Hand Embroidered Pure Cotton Kurti',
    sku: 'RM-CHK-WHT-S',
    size: 'S',
    color: 'White',
    previousStock: 6,
    adjustment: -1,
    newStock: 5,
    reason: 'Fabric inspection damage write-off',
    adminUser: 'Amit Patel (Inventory Manager)',
    timestamp: new Date(Date.now() - 86400000).toISOString(),
  },
];

const INITIAL_RETURNS: ReturnRequest[] = [];

export function parseCurrentLocation(allProducts?: Product[]): {
  view: ActiveView;
  productId: string | null;
  categorySlug: string | null;
  subcategorySlug: string | null;
  blogId: string | null;
} {
  if (typeof window === 'undefined') {
    return { view: 'home', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }

  const rawPath = (window.location.pathname || '').toLowerCase();
  const rawHash = (window.location.hash || '').toLowerCase();

  let pathStr = rawPath;
  if ((!pathStr || pathStr === '/') && rawHash && rawHash !== '#') {
    pathStr = rawHash.replace(/^#+/, '');
    if (!pathStr.startsWith('/')) pathStr = '/' + pathStr;
  }

  const clean = pathStr.replace(/^\/+|\/+$/g, '');
  const segments = clean.split('/').filter(Boolean);

  if (segments.length === 0) {
    return { view: 'home', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }

  const first = segments[0];

  if (first === 'admin') {
    return { view: 'admin', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'checkout') {
    return { view: 'checkout', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (
    first === 'trackyourorder' ||
    first === 'track-your-order' ||
    first === 'trackorder' ||
    first === 'track-order' ||
    first === 'track' ||
    first === 'tracking' ||
    first === 'order-tracking'
  ) {
    return { view: 'track-order', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'account') {
    return { view: 'account', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'wishlist') {
    return { view: 'wishlist', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'search') {
    return { view: 'search', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'blogs' || first === 'blog') {
    return { view: 'blogs', productId: null, categorySlug: null, subcategorySlug: null, blogId: segments[1] || null };
  }
  if (first === 'contact' || first === 'contact-us') {
    return { view: 'contact-us', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'size-guide') {
    return { view: 'size-guide', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'faqs' || first === 'faq') {
    return { view: 'faqs', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'privacy-policy') {
    return { view: 'privacy-policy', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'terms-conditions' || first === 'terms') {
    return { view: 'terms-conditions', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'cancellation-policy') {
    return { view: 'cancellation-policy', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'shipping-delivery' || first === 'shipping') {
    return { view: 'shipping-delivery', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'returns-exchange' || first === 'returns') {
    return { view: 'returns-exchange', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }
  if (first === 'stitching-services') {
    return { view: 'stitching-services', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }

  // Product detail: /product/:slugOrId or /p/:slugOrId
  if (first === 'product' || first === 'products' || first === 'p') {
    const slugOrId = segments[1] || null;
    let foundId = slugOrId;
    if (slugOrId) {
      const prodsToSearch = allProducts && allProducts.length > 0 ? allProducts : INITIAL_PRODUCTS;
      const matched = prodsToSearch.find((p) => p.slug === slugOrId || p.id === slugOrId);
      if (matched) foundId = matched.id;
    }
    return { view: 'product-detail', productId: foundId, categorySlug: null, subcategorySlug: null, blogId: null };
  }

  // Dedicated All Products page: /all-products or /products
  if (first === 'all-products' || (first === 'products' && !segments[1])) {
    return { view: 'all-products', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
  }

  // Collections & Catalogue:
  // /collection
  // /collection/:cat
  // /collection/:cat/:sub
  if (first === 'collection' || first === 'collections' || first === 'catalogue' || first === 'shop') {
    const cat = segments[1] || null;
    const sub = segments[2] || null;
    return { view: 'catalogue', productId: null, categorySlug: cat, subcategorySlug: sub, blogId: null };
  }

  if (first === 'category') {
    const cat = segments[1] || null;
    const sub = segments[2] || null;
    return { view: 'catalogue', productId: null, categorySlug: cat, subcategorySlug: sub, blogId: null };
  }

  // Direct category slug support: /kurti, /trouser, /trousers, /jewellery, /kurti-set, etc.
  const knownCategories = [
    'kurti',
    'kurtis',
    'trouser',
    'trousers',
    'kurti-set',
    'kurti-sets',
    'jewellery',
    'jewelry',
    'bottom',
    'bottom-wear',
    'embroidered-kurti',
    'embroidery',
    'long-kurti',
    'short-kurti',
    'sets',
    'festive',
    'new-arrivals',
    'bestseller',
    'bestsellers',
  ];
  if (knownCategories.includes(first)) {
    let cat = first;
    if (cat === 'trousers') cat = 'trouser';
    if (cat === 'kurtis') cat = 'kurti';
    if (cat === 'kurti-sets' || cat === 'sets') cat = 'kurti-set';
    if (cat === 'jewelry') cat = 'jewellery';
    const sub = segments[1] || null;
    return { view: 'catalogue', productId: null, categorySlug: cat, subcategorySlug: sub, blogId: null };
  }

  return { view: 'home', productId: null, categorySlug: null, subcategorySlug: null, blogId: null };
}

export function computeTargetPath(
  view: ActiveView,
  prodId: string | null,
  catSlug: string | null,
  subcatSlug: string | null,
  allProducts: Product[]
): string {
  if (view === 'admin') return '/admin';
  if (view === 'all-products') return '/all-products';
  if (view === 'product-detail') {
    if (prodId) {
      const prod = allProducts.find((p) => p.id === prodId || p.slug === prodId);
      const slug = prod?.slug || prodId;
      return `/product/${slug}`;
    }
    return '/collection';
  }
  if (view === 'catalogue') {
    if (catSlug && subcatSlug) {
      return `/collection/${catSlug}/${subcatSlug}`;
    }
    if (catSlug) {
      return `/collection/${catSlug}`;
    }
    return '/collection';
  }
  if (view === 'checkout') return '/checkout';
  if (view === 'track-order') return '/trackyourorder';
  if (view === 'account') return '/account';
  if (view === 'wishlist') return '/wishlist';
  if (view === 'search') return '/search';
  if (view === 'blogs') return '/blogs';
  if (view === 'contact-us' || view === 'contact') return '/contact-us';
  if (view === 'size-guide') return '/size-guide';
  if (view === 'faqs') return '/faqs';
  if (view === 'privacy-policy') return '/privacy-policy';
  if (view === 'terms-conditions') return '/terms-conditions';
  if (view === 'cancellation-policy') return '/cancellation-policy';
  if (view === 'shipping-delivery') return '/shipping-delivery';
  if (view === 'returns-exchange') return '/returns-exchange';
  if (view === 'stitching-services') return '/stitching-services';
  if (view === 'home') return '/';
  return '/';
}

const StoreContext = createContext<StoreContextType | undefined>(undefined);

export const StoreProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Navigation State
  const initialNav = useMemo(() => parseCurrentLocation(INITIAL_PRODUCTS), []);
  const [activeView, setActiveView] = useState<ActiveView>(initialNav.view);

  // Admin Security & Device Authentication State (Server-Authoritative Policy)
  const DEFAULT_NORMAL_INACTIVITY_MS = 30 * 60 * 1000; // 30 minutes
  const ADMIN_LAST_ACTIVITY_KEY = 'redmode_admin_last_activity';
  const ADMIN_SESSION_HINT_KEY = 'redmode_admin_has_session';
  const ADMIN_LOGOUT_SIGNAL_KEY = 'redmode_admin_logout_signal';

  const [isAdminAuthenticated, setIsAdminAuthenticated] = useState<boolean>(false);
  const [isAdminAuthChecking, setIsAdminAuthChecking] = useState<boolean>(() => {
    const hasHint =
      safeSessionGet('redmode_admin_auth') === 'true' ||
      safeLocalGet('redmode_admin_trusted') === 'true' ||
      safeLocalGet(ADMIN_SESSION_HINT_KEY) === 'true';
    return initialNav.view === 'admin' || hasHint;
  });
  const [adminConnectionError, setAdminConnectionError] = useState<string | null>(null);
  const [adminSessionMeta, setAdminSessionMeta] = useState<AdminSessionMeta | null>(null);
  const [adminSessionWarningSeconds, setAdminSessionWarningSeconds] = useState<number | null>(null);

  const [isAdminSessionExpired, setIsAdminSessionExpired] = useState<boolean>(false);
  const [adminSessionExpiredReason, setAdminSessionExpiredReason] = useState<
    AdminSessionExpiredReason | null
  >(null);

  const [adminSavedCredentials, setAdminSavedCredentials] = useState<{
    username: string;
    password?: string;
    saved: boolean;
  }>(() => readRememberedAdminUsername());

  const setRememberedAdminUsername = useCallback((username: string, remember: boolean) => {
    const updated = writeRememberedAdminUsername(username, remember);
    setAdminSavedCredentials(updated);
  }, []);

  // Multi-Employee Admin Users & Active Persona
  const [adminUsers, setAdminUsers] = useState<AdminUser[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_admin_users');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          const validRoles: AdminRole[] = ['Super Admin', 'Listing Admin', 'Label Admin', 'Listing + Label Admin'];
          const filtered = parsed
            .filter((u: AdminUser) => validRoles.includes(u.role))
            .map(({ password: _strippedPassword, ...safe }: AdminUser) => safe as AdminUser);
          const hasSuper = filtered.some((u: AdminUser) => u.role === 'Super Admin');
          if (hasSuper && filtered.length > 0) {
            const existingIds = new Set(filtered.map((u: AdminUser) => u.id));
            const missingDefaults = INITIAL_ADMIN_USERS.filter((u) => !existingIds.has(u.id));
            const merged = missingDefaults.length > 0 ? [...filtered, ...missingDefaults] : filtered;
            try {
              localStorage.setItem('redmode_admin_users', JSON.stringify(merged));
            } catch (e) {}
            return merged;
          }
        }
      }
    } catch (e) {}
    return INITIAL_ADMIN_USERS;
  });

  const [currentAdminUser, setCurrentAdminUser] = useState<AdminUser>(() => {
    try {
      const saved = localStorage.getItem('redmode_current_admin_user');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.id && parsed.name && parsed.role) {
          return parsed;
        }
      }
    } catch (e) {}
    return INITIAL_ADMIN_USERS[0];
  });

  // Enterprise Operating System State
  const [inventoryLogs, setInventoryLogs] = useState<InventoryLogEntry[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_inventory_logs');
      if (saved) return JSON.parse(saved);
    } catch (e) {}
    return INITIAL_INVENTORY_LOGS;
  });

  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_audit_logs');
      if (saved) return JSON.parse(saved);
    } catch (e) {}
    return INITIAL_AUDIT_LOGS;
  });

  const [returnsList, setReturnsList] = useState<ReturnRequest[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_returns_list');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return parsed.filter((r: ReturnRequest) => r && r.id && r.id !== 'ret-1' && r.id !== 'ret-2');
        }
      }
    } catch (e) {}
    return INITIAL_RETURNS;
  });

  const [customerNotes, setCustomerNotes] = useState<Record<string, string>>(() => {
    try {
      const saved = localStorage.getItem('redmode_customer_notes');
      if (saved) return JSON.parse(saved);
    } catch (e) {}
    return {};
  });

  const [selectedProductId, setSelectedProductId] = useState<string | null>(initialNav.productId);
  const [selectedProductColor, setSelectedProductColor] = useState<string | null>(null);
  const [selectedBlogId, setSelectedBlogId] = useState<string | null>(initialNav.blogId);
  const [adminTab, setAdminTab] = useState<AdminTab>('dashboard');
  const [shipmozoConfigured] = useState<boolean>(false);
  const [selectedCategorySlug, setSelectedCategorySlug] = useState<string | null>(initialNav.categorySlug);
  const [selectedSubcategorySlug, setSelectedSubcategorySlug] = useState<string | null>(initialNav.subcategorySlug);
  const [subcategoriesShowcaseCategorySlug, setSubcategoriesShowcaseCategorySlug] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [isCartOpen, setIsCartOpen] = useState<boolean>(false);
  const [lastAddedItem, setLastAddedItem] = useState<AddedItemInfo | null>(null);
  const [cartDrawerView, setCartDrawerView] = useState<'added-notification' | 'full-cart'>('full-cart');
  const [isSearchOpen, setIsSearchOpen] = useState<boolean>(false);
  const [isLoginOpen, setIsLoginOpen] = useState<boolean>(false);
  const [lastConfirmedOrder, setLastConfirmedOrder] = useState<Order | null>(null);

  // =========================================================================
  // IP GEOLOCATION & MULTI-CURRENCY LOCALIZATION (INR / USD)
  // =========================================================================
  const {
    geoData,
    isLoadingGeo,
    setManualCurrency,
    setManualCountry,
  } = useIpGeolocation();

  // Exchange rate: 1 USD ≈ 84 INR (configured standard rate)
  const exchangeRate = 84;

  const formatPrice = useCallback(
    (amountInInr: number) => {
      if (typeof amountInInr !== 'number' || isNaN(amountInInr) || amountInInr < 0) {
        amountInInr = 0;
      }
      if (geoData.currency === 'USD') {
        const usd = Math.max(1, Math.round((amountInInr / exchangeRate) * 100) / 100);
        return `$${usd.toFixed(2)}`;
      }
      return `₹${Math.round(amountInInr).toLocaleString('en-IN')}`;
    },
    [geoData.currency, exchangeRate]
  );

  const convertPrice = useCallback(
    (amountInInr: number) => {
      if (typeof amountInInr !== 'number' || isNaN(amountInInr) || amountInInr < 0) {
        return 0;
      }
      if (geoData.currency === 'USD') {
        return Math.max(1, Math.round((amountInInr / exchangeRate) * 100) / 100);
      }
      return Math.round(amountInInr);
    },
    [geoData.currency, exchangeRate]
  );

  const openProductDetail = (productId: string, initialColor?: string) => {
    setSelectedProductId(productId);
    setSelectedProductColor(initialColor || null);
    setActiveView('product-detail');
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  };

  // =========================================================================
  // NAVIGATION HISTORY STACK FOR PRECISE 1-STEP-AT-A-TIME BACK NAVIGATION
  // =========================================================================
  const navHistoryRef = useRef<Array<{
    activeView: ActiveView;
    selectedProductId: string | null;
    selectedProductColor: string | null;
    selectedCategorySlug: string | null;
    selectedSubcategorySlug: string | null;
  }>>([]);
  const isNavigatingBackRef = useRef<boolean>(false);
  const currentNavStateRef = useRef<{
    activeView: ActiveView;
    selectedProductId: string | null;
    selectedProductColor: string | null;
    selectedCategorySlug: string | null;
    selectedSubcategorySlug: string | null;
  }>({
    activeView,
    selectedProductId,
    selectedProductColor,
    selectedCategorySlug,
    selectedSubcategorySlug,
  });

  // Automatically track navigation changes and push previous state onto history stack
  useEffect(() => {
    if (isNavigatingBackRef.current) {
      currentNavStateRef.current = {
        activeView,
        selectedProductId,
        selectedProductColor,
        selectedCategorySlug,
        selectedSubcategorySlug,
      };
      isNavigatingBackRef.current = false;
      return;
    }

    const prev = currentNavStateRef.current;
    const isSame =
      prev.activeView === activeView &&
      prev.selectedProductId === selectedProductId &&
      prev.selectedProductColor === selectedProductColor &&
      prev.selectedCategorySlug === selectedCategorySlug &&
      prev.selectedSubcategorySlug === selectedSubcategorySlug;

    if (!isSame) {
      // Do not push a new history entry if only selectedProductColor changed on the same product-detail view
      const isOnlySameProductColorSync =
        prev.activeView === 'product-detail' &&
        activeView === 'product-detail' &&
        prev.selectedProductId === selectedProductId;

      if (!isOnlySameProductColorSync && prev.activeView !== 'admin' && activeView !== 'admin') {
        navHistoryRef.current.push({ ...prev });
        if (navHistoryRef.current.length > 50) {
          navHistoryRef.current.shift();
        }
      }
      currentNavStateRef.current = {
        activeView,
        selectedProductId,
        selectedProductColor,
        selectedCategorySlug,
        selectedSubcategorySlug,
      };
    }
  }, [activeView, selectedProductId, selectedProductColor, selectedCategorySlug, selectedSubcategorySlug]);

  const goBack = useCallback(() => {
    isNavigatingBackRef.current = true;
    setIsSearchOpen(false);

    // Pop past any duplicate history entries that point to the exact same current view/product
    let targetPrev: {
      activeView: ActiveView;
      selectedProductId: string | null;
      selectedProductColor: string | null;
      selectedCategorySlug: string | null;
      selectedSubcategorySlug: string | null;
    } | null = null;

    while (navHistoryRef.current.length > 0) {
      const candidate = navHistoryRef.current.pop()!;
      const isDuplicateOfCurrent =
        candidate.activeView === activeView &&
        (activeView !== 'product-detail' || candidate.selectedProductId === selectedProductId) &&
        (activeView !== 'catalogue' ||
          (candidate.selectedCategorySlug === selectedCategorySlug &&
            candidate.selectedSubcategorySlug === selectedSubcategorySlug));

      if (!isDuplicateOfCurrent) {
        targetPrev = candidate;
        break;
      }
    }

    if (targetPrev) {
      setSelectedProductId(targetPrev.selectedProductId);
      setSelectedProductColor(targetPrev.selectedProductColor);
      setSelectedCategorySlug(targetPrev.selectedCategorySlug);
      setSelectedSubcategorySlug(targetPrev.selectedSubcategorySlug);
      setActiveView(targetPrev.activeView);
    } else {
      // Intelligent fallback 1-step hierarchy if history stack is empty:
      if (activeView === 'product-detail') {
        setSelectedProductId(null);
        if (selectedCategorySlug) {
          setActiveView('catalogue');
        } else {
          setActiveView('home');
        }
      } else if (activeView === 'catalogue') {
        if (selectedSubcategorySlug) {
          // Go back 1 step: from subcategory product grid to subcategory selection screen
          setSelectedSubcategorySlug(null);
        } else {
          // Category has no subcategories, or on all products: go back 1 step to Home!
          setSelectedCategorySlug(null);
          setSelectedSubcategorySlug(null);
          setActiveView('home');
        }
      } else if (activeView !== 'home') {
        setActiveView('home');
      }
      // If already on 'home', do nothing - NEVER call window.history.back()
    }

    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [activeView, selectedProductId, selectedCategorySlug, selectedSubcategorySlug]);

  // Safe Normalization Helper to populate missing fields on stored products without resurrecting deleted items
  const normalizeProductsWithInitial = (rawList: Partial<Product>[], blacklist: string[] = []): Product[] => {
    if (!Array.isArray(rawList)) return [];

    const activeList = rawList
      .filter((p) => p && p.id && !blacklist.includes(p.id))
      .map((p) => rehydrateProductFromFirestore(p));

    return activeList.map((p: Partial<Product>) => {
      const initialMatch = INITIAL_PRODUCTS.find((ip) => ip.id === p.id);
      const userImages =
        Array.isArray(p.images) && p.images.length > 0
          ? p.images
          : p.mainImage
          ? [p.mainImage]
          : initialMatch?.images || [];
      const userMainImage = p.mainImage || userImages[0] || initialMatch?.mainImage || '';

      return {
        ...initialMatch,
        ...p,
        published: p.published !== false,
        inStock: p.inStock !== false,
        mainImage: userMainImage,
        images: userImages,
        sizes:
          Array.isArray(p.sizes) && p.sizes.length > 0
            ? p.sizes
            : initialMatch?.sizes || ['S', 'M', 'L', 'XL'],
        stockBySize: p.stockBySize || initialMatch?.stockBySize || {},
        seo: p.seo || initialMatch?.seo || { metaTitle: p.name || '', metaDescription: '', imageAlt: p.name || '' },
        highlights: p.highlights || initialMatch?.highlights,
        reviews: p.reviews || initialMatch?.reviews || [],
        rating: (() => {
          const revList = Array.isArray(p.reviews)
            ? p.reviews
            : Array.isArray(initialMatch?.reviews)
            ? initialMatch.reviews
            : [];
          if (revList.length > 0) {
            const avg = revList.reduce((sum, r) => sum + (Number(r.rating) || 5), 0) / revList.length;
            return Number(avg.toFixed(1));
          }
          return typeof p.rating === 'number' && (p.reviewCount || 0) > 0 && p.reviewCount !== 100
            ? p.rating
            : 0;
        })(),
        reviewCount: (() => {
          const revList = Array.isArray(p.reviews)
            ? p.reviews
            : Array.isArray(initialMatch?.reviews)
            ? initialMatch.reviews
            : [];
          if (revList.length > 0) return revList.length;
          return typeof p.reviewCount === 'number' && p.reviewCount !== 100 ? p.reviewCount : 0;
        })(),
        brand: p.brand || initialMatch?.brand || 'REDMODE',
        material: p.material || initialMatch?.material,
        fit: p.fit || initialMatch?.fit,
        pattern: p.pattern || initialMatch?.pattern,
        color: p.color || initialMatch?.color,
        colorOptions: (() => {
          if (Array.isArray(p.colorOptions) && p.colorOptions.length > 0) {
            return p.colorOptions;
          }
          return initialMatch?.colorOptions || [];
        })(),
        occasion: p.occasion || initialMatch?.occasion,
        countryOfOrigin: p.countryOfOrigin || initialMatch?.countryOfOrigin || 'India',
        sku: p.sku || initialMatch?.sku,
      } as Product;
    });
  };

  // Persistent State with Fallback & Safe Normalization
  const [products, setProducts] = useState<Product[]>(() => {
    let localDeleted: string[] = [];
    try {
      const saved = localStorage.getItem('redmode_deleted_product_ids');
      if (saved) localDeleted = JSON.parse(saved);
    } catch {}

    try {
      const saved = localStorage.getItem('redmode_products');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return normalizeProductsWithInitial(parsed, localDeleted);
        }
      }
    } catch (e) {
      console.error('Error parsing products from localStorage:', e);
    }
    // Only return INITIAL_PRODUCTS that are not in the deletion blacklist
    return INITIAL_PRODUCTS.filter((p) => !localDeleted.includes(p.id));
  });

  const [categories, setCategories] = useState<Category[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_categories');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Exclude any legacy subcategory slugs that got saved as top-level categories
          const legacySubcategorySlugs = new Set([
            'printed', 'printed-kurti',
            'embroidered', 'embroidered-kurti',
            'solids', 'classic-solids', 'simple',
            'short-kurti', 'long-kurti',
            'straight-fit', 'regular-fit',
            'cigarette-pants', 'flared-palazzos',
            'palazzo', 'pant', 'pants',
            'zari-work', 'chikankari',
            'festive-kurti-sets', 'daily-wear-sets',
          ]);

          let loadedCategories: Category[] = parsed
            .filter((c: Partial<Category>) => c && c.slug && !legacySubcategorySlugs.has(c.slug.toLowerCase()))
            .map((c: Partial<Category>) => {
              const catObj = {
                ...c,
                subcategories: Array.isArray(c.subcategories) ? c.subcategories : [],
              } as Category;
              // Clean any stale /assets/categories/ references
              if (catObj.imageUrl && catObj.imageUrl.startsWith('/assets/categories/')) {
                const initMatch = INITIAL_CATEGORIES.find((ic) => ic.id === catObj.id || ic.slug === catObj.slug);
                catObj.imageUrl = initMatch?.imageUrl || '';
                catObj.bannerUrl = initMatch?.bannerUrl || '';
              }
              return catObj;
            });

          // Ensure essential category subcategories exist if missing
          const kurtiCat = loadedCategories.find(
            (c) => c.slug === 'kurti' || c.name.toLowerCase() === 'kurti'
          );
          if (kurtiCat && (!kurtiCat.subcategories || kurtiCat.subcategories.length === 0)) {
            kurtiCat.subcategories = INITIAL_CATEGORIES[0].subcategories;
          }

          const trouserCat = loadedCategories.find(
            (c) => c.slug === 'trouser' || c.slug === 'bottom' || c.name.toLowerCase() === 'trouser'
          );
          if (trouserCat && (!trouserCat.subcategories || trouserCat.subcategories.length === 0)) {
            trouserCat.subcategories = INITIAL_CATEGORIES[1].subcategories;
          }

          // Ensure other essential categories exist in loaded list
          const existingSlugs = new Set(loadedCategories.map((c) => c.slug));
          for (const initCat of INITIAL_CATEGORIES) {
            if (!existingSlugs.has(initCat.slug)) {
              loadedCategories.push(initCat);
            }
          }

          // Maintain order sequence
          loadedCategories.sort((a, b) => (a.order || 0) - (b.order || 0));

          return loadedCategories;
        }
      }
    } catch (e) {
      console.error('Error parsing categories from localStorage:', e);
    }
    return INITIAL_CATEGORIES;
  });

  const [banners, setBanners] = useState<HeroBanner[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_banners');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (e) {}
    return INITIAL_BANNERS;
  });

  const [blogs, setBlogs] = useState<Blog[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_blogs');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (e) {}
    return INITIAL_BLOGS;
  });

  const LEGACY_DEMO_ORDER_IDS = new Set([
    '#12347', '#12346', '#12345', '#12344', '#12343',
    '12347', '12346', '12345', '12344', '12343',
  ]);

  const [orders, setOrders] = useState<Order[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_orders');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const realOrders = parsed.filter(
            (o) => o && o.id && !LEGACY_DEMO_ORDER_IDS.has(String(o.id).trim())
          );
          return realOrders;
        }
      }
    } catch (e) {}
    return INITIAL_ORDERS;
  });

  const [settings, setSettings] = useState<StoreSettings>(() => {
    try {
      const saved = localStorage.getItem('redmode_settings');
      if (saved) {
        const parsed = JSON.parse(saved);
        // Clean up legacy placeholder svg and fallback to official brand logo
        const cleanedLogoUrl =
          !parsed.logoUrl ||
          parsed.logoUrl === '/redmode-logo.svg' ||
          parsed.logoUrl === '/redmode-emblem.svg' ||
          parsed.logoUrl === '/redmode-icon.svg' ||
          parsed.logoUrl.includes('assets/2') ||
          parsed.logoUrl.includes('redmode-logo.png')
            ? '/assets/redmode-official-emblem.png'
            : parsed.logoUrl;
        if (
          parsed.supportEmail === 'support@redmode.in' ||
          parsed.supportEmail === 'myredmode@gmail.com' ||
          !parsed.supportEmail
        ) {
          parsed.supportEmail = 'MyRedMode@gmail.com';
        }
        if (
          !parsed.storeAddress ||
          parsed.storeAddress.toLowerCase().includes('jaipur') ||
          parsed.storeAddress.toLowerCase().includes('hawa mahal')
        ) {
          parsed.storeAddress = '1807 Zakir Hussain Colony, Meerut, Uttar Pradesh, 250002, India';
        }
        if (
          !parsed.whatsappNumber ||
          parsed.whatsappNumber.includes('74027') ||
          !parsed.whatsappNumber.replace(/\D/g, '').includes('7302797464')
        ) {
          parsed.whatsappNumber = '7302797464';
        }
        const delhiverySettings = {
          ...INITIAL_SETTINGS.delhiverySettings,
          ...(parsed.delhiverySettings || {}),
        };
        if (delhiverySettings.apiToken === 'de52f7425345a44f9e6f89fc01e86d942554a302') {
          delhiverySettings.apiToken = '';
        }
        if (!delhiverySettings.clientName || delhiverySettings.clientName === 'REDMODE_JAIPUR') {
          delhiverySettings.clientName = 'Redmode';
        }
        if (!delhiverySettings.warehouseName || delhiverySettings.warehouseName.includes('Jaipur')) {
          delhiverySettings.warehouseName = 'REDMODE B2C';
        }
        if (!delhiverySettings.pickupPincode || delhiverySettings.pickupPincode === '302002') {
          delhiverySettings.pickupPincode = '250002';
        }
        if (!delhiverySettings.pickupAddress || delhiverySettings.pickupAddress.includes('Jaipur')) {
          delhiverySettings.pickupAddress = '1807 Zakir Hussain Colony, Meerut, Uttar Pradesh, 250002, India';
        }

        const razorpaySettings = {
          ...INITIAL_SETTINGS.razorpaySettings,
          ...(parsed.razorpaySettings || {}),
        };
        if (razorpaySettings.keySecret === 'Asrb0WLHUFBi3iEU3FK1DfiN') {
          razorpaySettings.keySecret = '';
        }

        const deletedShippingChannelIds: string[] = Array.isArray(parsed.deletedShippingChannelIds)
          ? parsed.deletedShippingChannelIds
          : [];
        const shippingChannels = Array.isArray(parsed.shippingChannels)
          ? parsed.shippingChannels
              .filter((c: any) => c && !deletedShippingChannelIds.includes(c.id))
              .map((c: any) => ({
                ...c,
                apiKey: cleanIntegrationCredential(c.apiKey),
                apiSecret: cleanIntegrationCredential(c.apiSecret),
              }))
          : INITIAL_SETTINGS.shippingChannels;
        const activeShippingChannelId =
          parsed.activeShippingChannelId !== undefined ? parsed.activeShippingChannelId : 'delhivery';

        const deletedPaymentGatewayIds: string[] = Array.isArray(parsed.deletedPaymentGatewayIds)
          ? parsed.deletedPaymentGatewayIds
          : [];
        const paymentGateways = Array.isArray(parsed.paymentGateways)
          ? parsed.paymentGateways
              .filter((g: any) => g && !deletedPaymentGatewayIds.includes(g.id))
              .map((g: any) => ({
                ...g,
                apiKey: cleanIntegrationCredential(g.apiKey),
                apiSecret: cleanIntegrationCredential(g.apiSecret),
                webhookSecret: cleanIntegrationCredential(g.webhookSecret),
              }))
          : INITIAL_SETTINGS.paymentGateways;
        const activePaymentGatewayId =
          parsed.activePaymentGatewayId !== undefined ? parsed.activePaymentGatewayId : 'razorpay_domestic';
        const activeInternationalGatewayId =
          parsed.activeInternationalGatewayId !== undefined ? parsed.activeInternationalGatewayId : 'paypal_export';

        const deletedSmsGatewayIds: string[] = Array.isArray(parsed.deletedSmsGatewayIds)
          ? parsed.deletedSmsGatewayIds
          : [];
        const smsSettings = parsed.smsSettings
          ? {
              ...INITIAL_SETTINGS.smsSettings!,
              ...parsed.smsSettings,
              gateways: Array.isArray(parsed.smsSettings.gateways)
                ? parsed.smsSettings.gateways.filter((g: any) => g && !deletedSmsGatewayIds.includes(g.id))
                : INITIAL_SETTINGS.smsSettings!.gateways,
            }
          : INITIAL_SETTINGS.smsSettings;

        const whatsappSettings = parsed.whatsappIntegrationDeleted
          ? {
              ...INITIAL_SETTINGS.whatsappSettings!,
              ...(parsed.whatsappSettings || {}),
              enabled: false,
              accessToken: '',
              phoneNumberId: '',
              wabaId: '',
              phoneNumber: '',
              webhookVerifyToken: '',
            }
          : parsed.whatsappSettings || INITIAL_SETTINGS.whatsappSettings;

        const announcementBar = {
          ...INITIAL_SETTINGS.announcementBar,
          ...(parsed.announcementBar || {}),
          messages:
            parsed.announcementBar?.messages && parsed.announcementBar.messages.length > 0
              ? parsed.announcementBar.messages
              : INITIAL_SETTINGS.announcementBar?.messages || [],
        };

        return {
          ...INITIAL_SETTINGS,
          ...parsed,
          delhiverySettings,
          razorpaySettings,
          shippingChannels,
          activeShippingChannelId,
          deletedShippingChannelIds,
          paymentGateways,
          activePaymentGatewayId,
          activeInternationalGatewayId,
          deletedPaymentGatewayIds,
          smsSettings,
          deletedSmsGatewayIds,
          whatsappSettings,
          announcementBar,
          logoUrl: cleanedLogoUrl,
        };
      }
    } catch (e) {}
    return INITIAL_SETTINGS;
  });

  const [cart, setCart] = useState<CartItem[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_cart');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {}
    return [];
  });

  const [wishlist, setWishlist] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_wishlist');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
    } catch (e) {}
    return [];
  });

  const [contactMessages, setContactMessages] = useState<ContactMessage[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_messages');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return parsed.filter((m: ContactMessage) => m && m.id && m.id !== 'msg-1');
        }
      }
    } catch (e) {}
    return [];
  });

  const [userProfile, setUserProfile] = useState<UserProfile>(() => {
    const saved = localStorage.getItem('redmode_user') || sessionStorage.getItem('redmode_user_session');
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch (e) {
        // ignore parse error
      }
    }
    return {
      mobileOrEmail: '',
      isLoggedIn: false,
      savedAddresses: [],
      savedForThisDevice: true,
    };
  });

  // COD Admin Manual Overrides: Phone (10 digits) -> Boolean (true: allow COD, false: restrict to Prepaid)
  const [codOverrides, setCodOverrides] = useState<Record<string, boolean>>(() => {
    const saved = localStorage.getItem('redmode_cod_overrides');
    return saved ? JSON.parse(saved) : {};
  });

  useEffect(() => {
    localStorage.setItem('redmode_cod_overrides', JSON.stringify(codOverrides));
  }, [codOverrides]);

  // Signed server challenge tokens for customer OTP verification
  const otpChallengeTokensRef = useRef<Record<string, string>>({});
  const syncServerOrdersFnRef = useRef<(() => Promise<void>) | null>(null);

  // Track system deletions across Firestore so deleted items never resurrect on any client
  const [deletedIds, setDeletedIds] = useState<{
    deletedProductIds: string[];
    deletedCategoryIds: string[];
    deletedBannerIds: string[];
    deletedBlogIds: string[];
    deletedCouponIds: string[];
  }>(() => {
    let localDeleted: string[] = [];
    try {
      const saved = localStorage.getItem('redmode_deleted_product_ids');
      if (saved) localDeleted = JSON.parse(saved);
    } catch {}
    return {
      deletedProductIds: Array.isArray(localDeleted) ? localDeleted : [],
      deletedCategoryIds: [],
      deletedBannerIds: [],
      deletedBlogIds: [],
      deletedCouponIds: [],
    };
  });

  // Real-time listener for System Deletions
  useEffect(() => {
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = onSnapshot(
        doc(db, 'settings', 'system_deletions'),
        (snap) => {
          if (snap.exists()) {
            const data = snap.data();
            const delProducts: string[] = Array.isArray(data?.deletedProductIds) ? data.deletedProductIds : [];
            const delCategories: string[] = Array.isArray(data?.deletedCategoryIds) ? data.deletedCategoryIds : [];
            const delBanners: string[] = Array.isArray(data?.deletedBannerIds) ? data.deletedBannerIds : [];
            const delBlogs: string[] = Array.isArray(data?.deletedBlogIds) ? data.deletedBlogIds : [];
            const delCoupons: string[] = Array.isArray(data?.deletedCouponIds) ? data.deletedCouponIds : [];

            setDeletedIds({
              deletedProductIds: delProducts,
              deletedCategoryIds: delCategories,
              deletedBannerIds: delBanners,
              deletedBlogIds: delBlogs,
              deletedCouponIds: delCoupons,
            });

            try {
              localStorage.setItem('redmode_deleted_product_ids', JSON.stringify(delProducts));
            } catch {}

            // Immediately purge any deleted items from local active state
            if (delProducts.length > 0) {
              setProducts((prev) => prev.filter((p) => !delProducts.includes(p.id)));
            }
            if (delBlogs.length > 0) {
              setBlogs((prev) => prev.filter((b) => !delBlogs.includes(b.id)));
            }
            if (delCoupons.length > 0) {
              setCoupons((prev) => prev.filter((c) => !delCoupons.includes(c.id)));
            }
          }
        },
        (err) => {
          console.debug('Firestore system_deletions sync skipped:', err);
        }
      );
    } catch {}
    return () => {
      if (unsubscribe) unsubscribe();
    };
  }, []);

  // 1. Real-time Cloud Firestore Synchronization for Products across all devices & browsers
  useEffect(() => {
    let isCancelled = false;
    let unsubscribe: (() => void) | undefined;

    let localDeleted: string[] = [];
    try {
      const saved = localStorage.getItem('redmode_deleted_product_ids');
      if (saved) localDeleted = JSON.parse(saved);
    } catch {}
    const activeBlacklist = Array.from(new Set([...deletedIds.deletedProductIds, ...localDeleted]));

    const getProductTimeMs = (p: Partial<Product>): number => {
      const iso = toIsoTimestamp(p.updatedAt) || toIsoTimestamp(p.createdAt);
      if (!iso) return 0;
      const ms = new Date(iso).getTime();
      return isNaN(ms) ? 0 : ms;
    };

    const mergeProductLists = (
      currentList: Product[],
      incomingList: Product[],
      blacklist: string[]
    ): Product[] => {
      const initialIdSet = new Set(INITIAL_PRODUCTS.map((ip) => ip.id));
      const map = new Map<string, Product>();
      for (const item of currentList) {
        if (item && item.id && item.name && !blacklist.includes(item.id)) {
          map.set(item.id, item);
        }
      }
      for (const incoming of incomingList) {
        if (!incoming || !incoming.id || !incoming.name || blacklist.includes(incoming.id)) continue;
        const existing = map.get(incoming.id);
        if (!existing) {
          map.set(incoming.id, incoming);
        } else {
          const existingHasReal = !initialIdSet.has(existing.id) && productHasRealImage(existing);
          const incomingHasFakeOnly = !initialIdSet.has(incoming.id) && productHasFakePlaceholderOnly(incoming);

          // Only protect existing real images if incoming has a known fake Unsplash/ephemeral URL
          if (existingHasReal && incomingHasFakeOnly) {
            map.set(incoming.id, {
              ...incoming,
              mainImage: existing.mainImage,
              images: existing.images,
              colorOptions: existing.colorOptions,
            });
            continue;
          }

          const existingTime = getProductTimeMs(existing);
          const incomingTime = getProductTimeMs(incoming);
          if (incomingTime >= existingTime) {
            map.set(incoming.id, incoming);
          }
        }
      }
      return Array.from(map.values()).sort((a, b) => {
        const bTime = getProductTimeMs(b);
        const aTime = getProductTimeMs(a);
        if (bTime !== aTime) return bTime - aTime;
        return 0;
      });
    };

    // Fast local initial load from IndexedDB
    idbGet<Product[]>('redmode_products_v2')
      .then((idbProducts) => {
        if (idbProducts && Array.isArray(idbProducts) && !isCancelled) {
          const filtered = idbProducts.filter((p) => p && p.id && p.name && !activeBlacklist.includes(p.id));
          const normalized = normalizeProductsWithInitial(filtered, activeBlacklist);
          setProducts((prev) => mergeProductLists(prev, normalized, activeBlacklist));
        }
      })
      .catch(() => {});

    // Server-side persistent database load (/api/products)
    fetch('/api/products')
      .then((r) => r.json())
      .then((res) => {
        if (res?.success && Array.isArray(res.products) && res.products.length > 0 && !isCancelled) {
          let currentLocalDeleted: string[] = [];
          try {
            const saved = localStorage.getItem('redmode_deleted_product_ids');
            if (saved) currentLocalDeleted = JSON.parse(saved);
          } catch {}
          const fullBlacklist = Array.from(new Set([...deletedIds.deletedProductIds, ...currentLocalDeleted]));
          const normalized = normalizeProductsWithInitial(res.products, fullBlacklist);
          setProducts((prev) => {
            const merged = mergeProductLists(prev, normalized, fullBlacklist);
            idbSet('redmode_products_v2', merged).catch(() => {});
            try {
              localStorage.setItem('redmode_products', JSON.stringify(merged));
            } catch {}
            return merged;
          });
        }
      })
      .catch(() => {});

    // Active real-time Firestore onSnapshot listener
    try {
      unsubscribe = onSnapshot(
        collection(db, 'products'),
        (snap) => {
          if (!isCancelled) {
            let currentLocalDeleted: string[] = [];
            try {
              const saved = localStorage.getItem('redmode_deleted_product_ids');
              if (saved) currentLocalDeleted = JSON.parse(saved);
            } catch {}
            const fullBlacklist = Array.from(new Set([...deletedIds.deletedProductIds, ...currentLocalDeleted]));

            const fsProducts: Product[] = [];
            const fsIds = new Set<string>();
            const fsMap = new Map<string, Product>();
            snap.forEach((d) => {
              const data = d.data();
              const docId = data?.id || d.id;
              // Ignore incomplete stub documents that lack a valid product name
              if (data && docId && typeof data.name === 'string' && data.name.trim().length > 0) {
                fsIds.add(docId);
                if (!fullBlacklist.includes(docId)) {
                  const rehydrated = rehydrateProductFromFirestore({ ...(data as Product), id: docId }) as Product;
                  fsProducts.push(rehydrated);
                  fsMap.set(docId, rehydrated);
                }
              }
            });

            const normalized = normalizeProductsWithInitial(fsProducts, fullBlacklist);
            setProducts((prev) => {
              const merged = mergeProductLists(prev, normalized, fullBlacklist);
              idbSet('redmode_products_v2', merged).catch(() => {});
              try {
                localStorage.setItem('redmode_products', JSON.stringify(merged));
              } catch {}

              // Auto-sync any custom local product that failed to reach Firestore earlier OR has a real photo while Firestore only has a placeholder
              const initialIdSet = new Set(INITIAL_PRODUCTS.map((ip) => ip.id));
              merged.forEach((localProd) => {
                if (
                  localProd &&
                  localProd.id &&
                  localProd.name &&
                  !fullBlacklist.includes(localProd.id) &&
                  !initialIdSet.has(localProd.id)
                ) {
                  const fsDoc = fsMap.get(localProd.id);
                  const needsSync =
                    !fsIds.has(localProd.id) ||
                    (productHasRealImage(localProd) && !productHasRealImage(fsDoc));
                  if (needsSync) {
                    ensureCompactProductForFirestore(localProd)
                      .then((compactProd) =>
                        setDoc(
                          doc(db, 'products', localProd.id),
                          prepareProductForFirestore(compactProd),
                          { merge: true }
                        )
                      )
                      .catch((syncErr) => {
                        console.warn('Auto-sync local product to Firestore warning:', syncErr);
                      });
                  }
                }
              });

              return merged;
            });
          }
        },
        (fsErr) => {
          console.debug('Firestore products onSnapshot listener offline/skipped:', fsErr);
        }
      );
    } catch (err) {
      console.debug('Failed to initialize products onSnapshot:', err);
    }

    return () => {
      isCancelled = true;
      if (unsubscribe) unsubscribe();
    };
  }, [deletedIds.deletedProductIds]);

  // Real-time Orders synchronization via Backend API & Cloud Firestore
  useEffect(() => {
    let isCancelled = false;
    let unsubscribe: (() => void) | undefined;

    const mergeOrders = (current: Order[], incoming: Order[]): Order[] => {
      const map = new Map<string, Order>();
      for (const o of current) {
        if (o && o.id && !LEGACY_DEMO_ORDER_IDS.has(String(o.id).trim())) {
          map.set(o.id, o);
        }
      }
      for (const inc of incoming) {
        if (inc && inc.id && !LEGACY_DEMO_ORDER_IDS.has(String(inc.id).trim())) {
          const existing = map.get(inc.id);
          if (!existing) {
            map.set(inc.id, inc);
          } else {
            const exVer = Number(existing.syncVersion || 0);
            const incVer = Number(inc.syncVersion || 0);
            const exTime = new Date(existing.updatedAt || existing.createdAt || 0).getTime();
            const incTime = new Date(inc.updatedAt || inc.createdAt || 0).getTime();
            if (incVer > exVer || (incVer === exVer && incTime >= exTime)) {
              map.set(inc.id, { ...existing, ...inc });
            } else {
              // Keep newer authoritative state while picking up any missing telemetry fields
              map.set(inc.id, { ...inc, ...existing });
            }
          }
        }
      }
      return Array.from(map.values()).sort(
        (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
      );
    };

    const syncServerOrdersToStateAndFirestore = async (force = false) => {
      if (!force && typeof document !== 'undefined' && document.hidden) return;
      const adminToken = getAdminSessionToken();
      const hasSessionHint =
        Boolean(adminToken) ||
        safeSessionGet('redmode_admin_auth') === 'true' ||
        safeLocalGet('redmode_admin_trusted') === 'true' ||
        safeLocalGet(ADMIN_SESSION_HINT_KEY) === 'true';
      // Only authenticated staff/admin sessions should sync all store orders from /api/orders
      if (!hasSessionHint) return;
      try {
        const r = await adminFetch('/api/orders', { method: 'GET' });
        if (!r.ok) return;
        const res = await r.json();
        if (res?.success && Array.isArray(res.orders) && !isCancelled) {
          const serverOrders: Order[] = res.orders.filter(
            (o: any) => o && o.id && !LEGACY_DEMO_ORDER_IDS.has(String(o.id).trim())
          );
          setOrders((prev) => {
            const prevById = new Map<string, Order>(prev.map((o) => [o.id, o]));
            const merged = mergeOrders(prev, serverOrders);

            // Mirror only genuine server webhook/scheduler/admin transitions into Cloud Firestore
            for (const srvOrd of serverOrders) {
              const prevOrd = prevById.get(srvOrd.id);
              const srvVer = Number(srvOrd.syncVersion || 0);
              const prevVer = Number(prevOrd?.syncVersion || 0);
              const statusChanged =
                !prevOrd ||
                prevOrd.orderStatus !== srvOrd.orderStatus ||
                prevOrd.customerConfirmed !== srvOrd.customerConfirmed ||
                prevOrd.confirmationMethod !== srvOrd.confirmationMethod ||
                prevOrd.awb_number !== srvOrd.awb_number ||
                prevOrd.reminder23hSent !== srvOrd.reminder23hSent ||
                prevOrd.needsManualFollowUp !== srvOrd.needsManualFollowUp ||
                prevOrd.whatsappStatus !== srvOrd.whatsappStatus ||
                prevOrd.whatsappDeliveryStatus !== srvOrd.whatsappDeliveryStatus ||
                prevOrd.pickedUpAt !== srvOrd.pickedUpAt ||
                prevOrd.deliveredAt !== srvOrd.deliveredAt ||
                srvVer > prevVer;

              if (statusChanged) {
                const orderDocId = srvOrd.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
                const needsFirestoreStockSync =
                  srvOrd.orderStatus === 'Cancelled' &&
                  (srvOrd.cancellationSource === 'whatsapp_customer' ||
                    srvOrd.cancellationSource === 'admin' ||
                    srvOrd.cancellationSource === 'system_48h_timeout') &&
                  srvOrd.inventoryRestored === true &&
                  !srvOrd.firestoreInventoryRestored &&
                  !prevOrd?.firestoreInventoryRestored;

                if (needsFirestoreStockSync) {
                  // Atomically mirror server-side CANCEL stock restoration to Cloud Firestore once only
                  restoreOrderInventory({ ...srvOrd, inventoryRestored: false });
                  const syncedOrd: Order = { ...srvOrd, firestoreInventoryRestored: true };
                  setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(syncedOrd), { merge: true }).catch(
                    () => {}
                  );
                  fetch('/api/orders', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(syncedOrd),
                  }).catch(() => {});
                } else {
                  setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(srvOrd), { merge: true }).catch(
                    () => {}
                  );
                }
              }
            }

            return merged;
          });
        }
      } catch {}
    };

    syncServerOrdersFnRef.current = () => syncServerOrdersToStateAndFirestore(true);

    void syncServerOrdersToStateAndFirestore(true);
    const pollTimer = setInterval(() => {
      void syncServerOrdersToStateAndFirestore(false);
    }, 15000);
    const onFocusSync = () => {
      void syncServerOrdersToStateAndFirestore(true);
    };
    const onVisibilitySync = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void syncServerOrdersToStateAndFirestore(true);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', onFocusSync);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilitySync);
    }

    try {
      unsubscribe = onSnapshot(
        collection(db, 'orders'),
        (snap) => {
          if (!isCancelled && !snap.empty) {
            const fsOrders: Order[] = [];
            snap.forEach((d) => {
              const data = d.data() as Order;
              if (data && data.id && !LEGACY_DEMO_ORDER_IDS.has(String(data.id).trim())) {
                fsOrders.push(data);
              }
            });
            if (fsOrders.length > 0) {
              setOrders((prev) => mergeOrders(prev, fsOrders));
            }
          }
        },
        () => {}
      );
    } catch {}

    return () => {
      isCancelled = true;
      clearInterval(pollTimer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', onFocusSync);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilitySync);
      }
      if (unsubscribe) unsubscribe();
    };
  }, []);

  // Immediately pull latest server orders as soon as an admin/staff member signs in
  useEffect(() => {
    if (isAdminAuthenticated && syncServerOrdersFnRef.current) {
      void syncServerOrdersFnRef.current();
    }
  }, [isAdminAuthenticated]);

  // Sync to IndexedDB and LocalStorage as offline fallback
  useEffect(() => {
    idbSet('redmode_products_v2', products).catch(() => {});
    try {
      localStorage.setItem('redmode_products', JSON.stringify(products));
    } catch {}
  }, [products]);

  useEffect(() => {
    try {
      localStorage.setItem('redmode_categories', JSON.stringify(categories));
    } catch {}
    idbSet('redmode_categories_v2', categories).catch(() => {});
  }, [categories]);

  // 2. Real-time Cloud Firestore Synchronization for Categories across all devices & browsers
  useEffect(() => {
    let isCancelled = false;
    let unsubscribe: (() => void) | undefined;

    try {
      unsubscribe = onSnapshot(
        collection(db, 'categories'),
        (snap) => {
          if (!isCancelled) {
            const fsCategories: Category[] = [];
            snap.forEach((d) => {
              const data = d.data();
              if (data && data.id && !deletedIds.deletedCategoryIds.includes(data.id)) {
                const cat = { ...(data as Category) };
                if (cat.imageUrl && cat.imageUrl.startsWith('/assets/categories/')) {
                  const initMatch = INITIAL_CATEGORIES.find((ic) => ic.id === cat.id || ic.slug === cat.slug);
                  cat.imageUrl = initMatch?.imageUrl || '';
                  cat.bannerUrl = initMatch?.bannerUrl || '';
                }
                fsCategories.push(cat);
              }
            });

            if (fsCategories.length > 0) {
              fsCategories.sort((a, b) => (a.order || 0) - (b.order || 0));
              setCategories(fsCategories);
              try {
                localStorage.setItem('redmode_categories', JSON.stringify(fsCategories));
              } catch {}
              idbSet('redmode_categories_v2', fsCategories).catch(() => {});
            }
          }
        },
        (err) => {
          console.debug('Firestore categories onSnapshot listener offline/skipped:', err);
        }
      );
    } catch (err) {
      console.debug('Failed to initialize categories onSnapshot:', err);
    }

    return () => {
      isCancelled = true;
      if (unsubscribe) unsubscribe();
    };
  }, [deletedIds.deletedCategoryIds]);

  // 3. Real-time Cloud Firestore Synchronization for Promotional Banners
  useEffect(() => {
    let isCancelled = false;
    let unsubscribe: (() => void) | undefined;

    try {
      unsubscribe = onSnapshot(
        collection(db, 'banners'),
        (snap) => {
          if (!isCancelled) {
            const fsBanners: HeroBanner[] = [];
            snap.forEach((d) => {
              const data = d.data();
              if (data && data.id && !deletedIds.deletedBannerIds.includes(data.id)) {
                fsBanners.push(data as HeroBanner);
              }
            });

            if (fsBanners.length > 0) {
              setBanners(fsBanners);
              try {
                localStorage.setItem('redmode_banners', JSON.stringify(fsBanners));
              } catch {}
            }
          }
        },
        (err) => {
          console.debug('Firestore banners onSnapshot offline/skipped:', err);
        }
      );
    } catch (err) {
      console.debug('Failed to initialize banners onSnapshot:', err);
    }

    return () => {
      isCancelled = true;
      if (unsubscribe) unsubscribe();
    };
  }, [deletedIds.deletedBannerIds]);

  // 3b. Real-time Cloud Firestore Synchronization for Blogs, Coupons, Returns, Inquiries & Audit Logs
  useEffect(() => {
    let isCancelled = false;
    const unsubs: Array<() => void> = [];

    try {
      unsubs.push(
        onSnapshot(
          collection(db, 'blogs'),
          (snap) => {
            if (!isCancelled && !snap.empty) {
              const fsBlogs: Blog[] = [];
              snap.forEach((d) => {
                const data = d.data() as Blog;
                if (data && data.id && !deletedIds.deletedBlogIds.includes(data.id)) {
                  fsBlogs.push(data);
                }
              });
              if (fsBlogs.length > 0) {
                fsBlogs.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
                setBlogs(fsBlogs);
                try {
                  localStorage.setItem('redmode_blogs', JSON.stringify(fsBlogs));
                } catch {}
              }
            }
          },
          () => {}
        )
      );
    } catch {}

    try {
      unsubs.push(
        onSnapshot(
          collection(db, 'coupons'),
          (snap) => {
            if (!isCancelled && !snap.empty) {
              const fsCoupons: Coupon[] = [];
              snap.forEach((d) => {
                const data = d.data() as Coupon;
                if (data && data.id && !deletedIds.deletedCouponIds.includes(data.id)) {
                  fsCoupons.push(data);
                }
              });
              if (fsCoupons.length > 0) {
                setCoupons((prev) => {
                  const map = new Map<string, Coupon>();
                  prev.forEach((c) => {
                    if (!deletedIds.deletedCouponIds.includes(c.id)) map.set(c.id, c);
                  });
                  fsCoupons.forEach((c) => map.set(c.id, c));
                  const merged = Array.from(map.values());
                  try {
                    localStorage.setItem('redmode_coupons', JSON.stringify(merged));
                  } catch {}
                  return merged;
                });
              }
            }
          },
          () => {}
        )
      );
    } catch {}

    try {
      unsubs.push(
        onSnapshot(
          collection(db, 'returns'),
          (snap) => {
            if (!isCancelled && !snap.empty) {
              const fsReturns: ReturnRequest[] = [];
              snap.forEach((d) => {
                const data = d.data() as ReturnRequest;
                if (data && data.id && data.id !== 'ret-1' && data.id !== 'ret-2') {
                  fsReturns.push(data);
                }
              });
              if (fsReturns.length > 0) {
                setReturnsList((prev) => {
                  const map = new Map<string, ReturnRequest>();
                  prev.forEach((r) => {
                    if (r.id !== 'ret-1' && r.id !== 'ret-2') map.set(r.id, r);
                  });
                  fsReturns.forEach((r) => map.set(r.id, r));
                  const merged = Array.from(map.values()).sort(
                    (a, b) => new Date(b.requestDate || 0).getTime() - new Date(a.requestDate || 0).getTime()
                  );
                  try {
                    localStorage.setItem('redmode_returns_list', JSON.stringify(merged));
                  } catch {}
                  return merged;
                });
              }
            }
          },
          () => {}
        )
      );
    } catch {}

    try {
      unsubs.push(
        onSnapshot(
          collection(db, 'inquiries'),
          (snap) => {
            if (!isCancelled && !snap.empty) {
              const fsMsgs: ContactMessage[] = [];
              snap.forEach((d) => {
                const data = d.data() as ContactMessage;
                if (data && data.id && data.id !== 'msg-1') {
                  fsMsgs.push(data);
                }
              });
              if (fsMsgs.length > 0) {
                setContactMessages((prev) => {
                  const map = new Map<string, ContactMessage>();
                  prev.forEach((m) => {
                    if (m.id !== 'msg-1') map.set(m.id, m);
                  });
                  fsMsgs.forEach((m) => map.set(m.id, m));
                  const merged = Array.from(map.values()).sort(
                    (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
                  );
                  try {
                    localStorage.setItem('redmode_messages', JSON.stringify(merged));
                  } catch {}
                  return merged;
                });
              }
            }
          },
          () => {}
        )
      );
    } catch {}

    try {
      unsubs.push(
        onSnapshot(
          collection(db, 'audit_logs'),
          (snap) => {
            if (!isCancelled && !snap.empty) {
              const fsLogs: AuditLogEntry[] = [];
              snap.forEach((d) => {
                const data = d.data() as any;
                if (data && data.action && data.timestamp) {
                  fsLogs.push({
                    id: data.id || d.id,
                    who: data.who || data.adminName || 'Admin',
                    role: data.role || 'Super Admin',
                    action: data.action,
                    entity: data.entity || 'Settings',
                    entityId: data.entityId || '',
                    oldValue: data.oldValue,
                    newValue: data.newValue,
                    timestamp: data.timestamp,
                  });
                }
              });
              if (fsLogs.length > 0) {
                setAuditLogs((prev) => {
                  const map = new Map<string, AuditLogEntry>();
                  prev.forEach((l) => map.set(l.id, l));
                  fsLogs.forEach((l) => map.set(l.id, l));
                  const merged = Array.from(map.values())
                    .sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime())
                    .slice(0, 200);
                  try {
                    localStorage.setItem('redmode_audit_logs', JSON.stringify(merged));
                  } catch {}
                  return merged;
                });
              }
            }
          },
          () => {}
        )
      );
    } catch {}

    return () => {
      isCancelled = true;
      unsubs.forEach((u) => u());
    };
  }, [deletedIds.deletedBlogIds, deletedIds.deletedCouponIds]);

  // 4. Real-time Cloud Firestore Synchronization for Store Settings (Payment gateways, announcements, store details)
  useEffect(() => {
    let isCancelled = false;
    let unsubscribe: (() => void) | undefined;

    try {
      unsubscribe = onSnapshot(
        doc(db, 'settings', 'store_settings'),
        (snap) => {
          if (snap.exists() && !isCancelled) {
            const data = snap.data();
            if (data && Object.keys(data).length > 0) {
              setSettings((prev) => {
                const merged = mergeIntegrationSettingsPreservingSecrets(prev, data);
                if (
                  !merged.storeAddress ||
                  merged.storeAddress.toLowerCase().includes('jaipur') ||
                  merged.storeAddress.toLowerCase().includes('hawa mahal') ||
                  merged.storeAddress.toLowerCase().includes('mumbai') ||
                  merged.storeAddress.toLowerCase().includes('surat')
                ) {
                  merged.storeAddress = '1807 Zakir Hussain Colony, Meerut, Uttar Pradesh, 250002, India';
                }
                if (
                  !merged.whatsappNumber ||
                  merged.whatsappNumber.includes('74027') ||
                  !merged.whatsappNumber.replace(/\D/g, '').includes('7302797464')
                ) {
                  merged.whatsappNumber = '7302797464';
                }
                if (
                  !merged.supportEmail ||
                  merged.supportEmail.toLowerCase() === 'support@redmode.in' ||
                  merged.supportEmail.toLowerCase() === 'myredmode@gmail.com'
                ) {
                  merged.supportEmail = 'MyRedMode@gmail.com';
                }
                if (merged.smsSettings) {
                  const prevGateways = Array.isArray(prev.smsSettings?.gateways) ? prev.smsSettings!.gateways : [];
                  const rawGateways = Array.isArray(merged.smsSettings.gateways) ? merged.smsSettings.gateways : [];
                  const deletedSmsIds = Array.isArray(merged.deletedSmsGatewayIds) ? merged.deletedSmsGatewayIds : [];
                  const hadMoreThanTwo = rawGateways.some((g) => g.provider !== 'twofactor' && g.provider !== 'meta_whatsapp');

                  const cleanedGateways = rawGateways
                    .filter((g) => g && (g.provider === 'twofactor' || g.provider === 'meta_whatsapp') && !deletedSmsIds.includes(g.id))
                    .map((found) => {
                      const defGw = INITIAL_SETTINGS.smsSettings!.gateways.find((d) => d.provider === found.provider);
                      const prevGw = prevGateways.find((g) => g.provider === found.provider);
                      if (found.provider === 'twofactor') {
                        const candidateTfKey =
                          cleanIntegrationCredential(found?.apiKey) ||
                          cleanIntegrationCredential(prevGw?.apiKey);
                        return {
                          ...(defGw || {}),
                          ...found,
                          id: 'twofactor',
                          provider: 'twofactor' as const,
                          enabled: found.enabled ?? true,
                          apiKey: candidateTfKey.length >= 8 ? candidateTfKey : '',
                        };
                      }
                      const candidateWaToken =
                        cleanIntegrationCredential(found?.accessToken) ||
                        cleanIntegrationCredential(prevGw?.accessToken);
                      return {
                        ...(defGw || {}),
                        ...found,
                        id: 'meta_whatsapp',
                        provider: 'meta_whatsapp' as const,
                        enabled: found.enabled ?? true,
                        phoneNumberId:
                          !found?.phoneNumberId || found.phoneNumberId === '109845729104823'
                            ? (prevGw?.phoneNumberId && prevGw.phoneNumberId !== '109845729104823'
                                ? prevGw.phoneNumberId
                                : '1375149605673144')
                            : found.phoneNumberId,
                        wabaId:
                          !found?.wabaId || found.wabaId === '392019482910482'
                            ? (prevGw?.wabaId && prevGw.wabaId !== '392019482910482'
                                ? prevGw.wabaId
                                : '2745819689145292')
                            : found.wabaId,
                        accessToken: candidateWaToken,
                      };
                    });

                  const nextActiveId =
                    merged.smsSettings.activeProviderId === 'fast2sms' || merged.smsSettings.activeProviderId === 'msg91'
                      ? (cleanedGateways.find((g) => g.id === 'meta_whatsapp')?.id || cleanedGateways[0]?.id || '')
                      : (cleanedGateways.some((g) => g.id === merged.smsSettings?.activeProviderId)
                          ? merged.smsSettings.activeProviderId
                          : cleanedGateways.find((g) => g.id === 'meta_whatsapp')?.id || cleanedGateways[0]?.id || '');
                  const nextFallbackId =
                    merged.smsSettings.fallbackProviderId &&
                    merged.smsSettings.fallbackProviderId !== nextActiveId &&
                    cleanedGateways.some((g) => g.id === merged.smsSettings?.fallbackProviderId)
                      ? merged.smsSettings.fallbackProviderId
                      : undefined;

                  merged.smsSettings = {
                    ...merged.smsSettings,
                    enabled: merged.smsSettings.enabled ?? true,
                    activeProviderId: nextActiveId,
                    fallbackProviderId: nextFallbackId,
                    gateways: cleanedGateways.map((g) => ({
                      ...g,
                      isPrimary: g.id === nextActiveId,
                    })),
                  };

                  if (hadMoreThanTwo) {
                    setDoc(
                      doc(db, 'settings', 'store_settings'),
                      sanitizeSettingsForPublicFirestore({ smsSettings: merged.smsSettings }),
                      { merge: true }
                    ).catch(() => {});
                  }
                }
                try {
                  localStorage.setItem('redmode_settings', JSON.stringify(merged));
                } catch {}
                return merged;
              });
            }
          }
        },
        (err) => {
          console.debug('Firestore store_settings onSnapshot offline/skipped:', err);
        }
      );
    } catch (err) {
      console.debug('Failed to initialize store_settings onSnapshot:', err);
    }

    return () => {
      isCancelled = true;
      if (unsubscribe) unsubscribe();
    };
  }, []);

  const syncCategoriesToCloud = async (): Promise<{ success: boolean; count: number }> => {
    try {
      let count = 0;
      for (const cat of categories) {
        await setDoc(doc(db, 'categories', cat.id), cleanForFirestore(cat), { merge: true });
        count++;
      }
      return { success: true, count };
    } catch (e) {
      console.error('Failed to sync categories to cloud:', e);
      return { success: false, count: 0 };
    }
  };

  useEffect(() => {
    localStorage.setItem('redmode_banners', JSON.stringify(banners));
  }, [banners]);

  useEffect(() => {
    localStorage.setItem('redmode_blogs', JSON.stringify(blogs));
  }, [blogs]);

  useEffect(() => {
    localStorage.setItem('redmode_orders', JSON.stringify(orders));
  }, [orders]);

  // Automatic 24-Hour Expiration Check:
  // If an unconfirmed order exceeds 24 hours without customer reply,
  // mark it as Expired (Grey status), cancel it automatically, and send NO message to customer.
  useEffect(() => {
    const checkAndExpireUnconfirmed = () => {
      setOrders((prev) => {
        let changed = false;
        const now = Date.now();
        const updated = prev.map((order) => {
          const isConfirmed =
            order.customerConfirmed ||
            order.codVerificationStatus === 'CONFIRMED' ||
            order.orderStatus === 'Confirmed' ||
            order.orderStatus === 'Shipped' ||
            order.orderStatus === 'SHIPPED' ||
            order.orderStatus === 'Delivered' ||
            order.orderStatus === 'DELIVERED';
          const isCancelled =
            order.orderStatus === 'Cancelled' ||
            (order.orderStatus as any) === 'CANCELLED' ||
            order.codVerificationStatus === 'REJECTED';
          const isAlreadyExpired = order.orderStatus === 'Expired' || order.isExpired === true;

          if (isConfirmed || isCancelled || isAlreadyExpired) return order;

          const refTime = order.confirmationSentAt
            ? new Date(order.confirmationSentAt).getTime()
            : order.scheduledConfirmationTime
            ? new Date(order.scheduledConfirmationTime).getTime()
            : new Date(order.createdAt || now).getTime();

          const hoursElapsed = (now - refTime) / (1000 * 60 * 60);

          // If 24 hours over without reply: automatically move to Cancelled (24h Expired), send NO message to customer
          if (hoursElapsed >= 24) {
            changed = true;
            return {
              ...order,
              orderStatus: 'Cancelled' as OrderStatus,
              isExpired: true,
              expiredAt: order.expiredAt || new Date().toISOString(),
            };
          }

          // If 23 hours reached without reply: trigger 23-hour gentle follow-up message
          if (hoursElapsed >= 23 && !order.reminder23hSent) {
            changed = true;
            return {
              ...order,
              reminder23hSent: true,
              reminder23hSentAt: new Date().toISOString(),
            };
          }

          return order;
        });

        return changed ? updated : prev;
      });
    };

    checkAndExpireUnconfirmed();
    const timer = setInterval(checkAndExpireUnconfirmed, 60000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    localStorage.setItem('redmode_settings', JSON.stringify(settings));
  }, [settings]);

  useEffect(() => {
    localStorage.setItem('redmode_cart', JSON.stringify(cart));
  }, [cart]);

  useEffect(() => {
    localStorage.setItem('redmode_wishlist', JSON.stringify(wishlist));
  }, [wishlist]);

  useEffect(() => {
    localStorage.setItem('redmode_messages', JSON.stringify(contactMessages));
  }, [contactMessages]);

  const [coupons, setCoupons] = useState<Coupon[]>(() => {
    try {
      const saved = localStorage.getItem('redmode_coupons');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      }
    } catch (e) {}
    return [
      {
        id: 'c1',
        code: 'REDMODE10',
        discountType: 'PERCENTAGE',
        discountValue: 10,
        minOrderValue: 999,
        maxDiscount: 500,
        startDate: '2026-01-01',
        expiryDate: '2026-12-31',
        usageLimit: 1000,
        usedCount: 42,
        active: true,
        description: 'Get 10% instant discount on orders above ₹999.',
      },
      {
        id: 'c2',
        code: 'WELCOME15',
        discountType: 'PERCENTAGE',
        discountValue: 15,
        minOrderValue: 1499,
        maxDiscount: 750,
        startDate: '2026-01-01',
        expiryDate: '2026-12-31',
        usageLimit: 500,
        usedCount: 19,
        active: true,
        description: '15% off on your first order with RedMode.',
      },
      {
        id: 'c3',
        code: 'FESTIVE200',
        discountType: 'FLAT',
        discountValue: 200,
        minOrderValue: 1999,
        startDate: '2026-01-01',
        expiryDate: '2026-12-31',
        usageLimit: 250,
        usedCount: 8,
        active: true,
        description: 'Flat ₹200 savings on designer festive wear.',
      },
    ];
  });

  useEffect(() => {
    localStorage.setItem('redmode_coupons', JSON.stringify(coupons));
  }, [coupons]);

  useEffect(() => {
    if (userProfile.isLoggedIn) {
      if (userProfile.savedForThisDevice !== false) {
        localStorage.setItem('redmode_user', JSON.stringify(userProfile));
        sessionStorage.removeItem('redmode_user_session');
      } else {
        sessionStorage.setItem('redmode_user_session', JSON.stringify(userProfile));
        localStorage.removeItem('redmode_user');
      }
    } else {
      localStorage.removeItem('redmode_user');
      sessionStorage.removeItem('redmode_user_session');
    }
  }, [userProfile]);

  const [appliedCouponCode, setAppliedCouponCode] = useState<string | null>(null);

  // Cart Calculations
  const cartSubtotal = cart.reduce((sum, item) => sum + item.product.price * item.quantity, 0);

  // Automatic ₹999 Offer Rule:
  // "₹999 offer automatically apply hoga jab cart value ₹999 ya usse zyada ho.
  // Customer ko manually coupon enter nahi karna padega."
  const isAutoDiscountApplied = cartSubtotal >= (settings.autoDiscountThreshold || 999);
  const autoDiscountAmount = isAutoDiscountApplied
    ? Math.round((cartSubtotal * (settings.autoDiscountPercent || 10)) / 100)
    : 0;

  // Validate applied coupon against live cartSubtotal, active status, date range, and usage limit
  const appliedCoupon: Coupon | null = useMemo(() => {
    if (!appliedCouponCode || cartSubtotal <= 0) return null;
    const found = coupons.find(
      (c) => c.code.toUpperCase().trim() === appliedCouponCode.toUpperCase().trim() && c.active
    );
    if (!found) return null;
    if (cartSubtotal < (found.minOrderValue || 0)) return null;
    const nowMs = Date.now();
    if (found.startDate) {
      const startMs = new Date(found.startDate).getTime();
      if (!isNaN(startMs) && nowMs < startMs) return null;
    }
    if (found.expiryDate) {
      const endDate = new Date(found.expiryDate);
      endDate.setHours(23, 59, 59, 999);
      if (!isNaN(endDate.getTime()) && nowMs > endDate.getTime()) return null;
    }
    if (typeof found.usageLimit === 'number' && found.usageLimit > 0 && found.usedCount >= found.usageLimit) {
      return null;
    }
    return found;
  }, [appliedCouponCode, coupons, cartSubtotal]);

  const couponDiscountAmount = useMemo(() => {
    if (!appliedCoupon || cartSubtotal <= 0) return 0;
    const announcementCode = (settings.announcementBar?.couponCode || 'REDMODE10').toUpperCase().trim();
    // If the applied coupon is the same as the automatic 10% offer code and auto discount is already applied,
    // don't double-apply the same 10% offer
    if (appliedCoupon.code.toUpperCase().trim() === announcementCode && isAutoDiscountApplied) {
      return 0;
    }
    let rawDisc = 0;
    if (appliedCoupon.discountType === 'PERCENTAGE') {
      rawDisc = Math.round((cartSubtotal * appliedCoupon.discountValue) / 100);
      if (typeof appliedCoupon.maxDiscount === 'number' && appliedCoupon.maxDiscount > 0) {
        rawDisc = Math.min(rawDisc, appliedCoupon.maxDiscount);
      }
    } else {
      rawDisc = Math.round(appliedCoupon.discountValue);
    }
    const maxAllowed = Math.max(0, cartSubtotal - autoDiscountAmount);
    return Math.min(rawDisc, maxAllowed);
  }, [appliedCoupon, cartSubtotal, autoDiscountAmount, isAutoDiscountApplied, settings.announcementBar?.couponCode]);

  const applyCoupon = (rawCode: string): { success: boolean; message: string } => {
    const cleanCode = (rawCode || '').toUpperCase().trim();
    if (!cleanCode) {
      return { success: false, message: 'Please enter a valid coupon code.' };
    }
    const found = coupons.find((c) => c.code.toUpperCase().trim() === cleanCode);
    if (!found || !found.active) {
      return { success: false, message: `Coupon code "${cleanCode}" is invalid or inactive.` };
    }
    const nowMs = Date.now();
    if (found.startDate) {
      const startMs = new Date(found.startDate).getTime();
      if (!isNaN(startMs) && nowMs < startMs) {
        return { success: false, message: `Coupon "${cleanCode}" is not active yet.` };
      }
    }
    if (found.expiryDate) {
      const endDate = new Date(found.expiryDate);
      endDate.setHours(23, 59, 59, 999);
      if (!isNaN(endDate.getTime()) && nowMs > endDate.getTime()) {
        return { success: false, message: `Coupon "${cleanCode}" has expired.` };
      }
    }
    if (typeof found.usageLimit === 'number' && found.usageLimit > 0 && found.usedCount >= found.usageLimit) {
      return { success: false, message: `Coupon "${cleanCode}" has reached its maximum usage limit.` };
    }
    if (cartSubtotal < (found.minOrderValue || 0)) {
      return {
        success: false,
        message: `Minimum order of ₹${found.minOrderValue} is required to use "${cleanCode}". Add ₹${found.minOrderValue - cartSubtotal} more.`,
      };
    }

    setAppliedCouponCode(found.code.toUpperCase().trim());
    const announcementCode = (settings.announcementBar?.couponCode || 'REDMODE10').toUpperCase().trim();
    if (found.code.toUpperCase().trim() === announcementCode && isAutoDiscountApplied) {
      return {
        success: true,
        message: `Coupon ${found.code} verified! Automatic ${settings.autoDiscountPercent || 10}% discount (₹${autoDiscountAmount}) is active on your bag.`,
      };
    }
    return {
      success: true,
      message: `Coupon "${found.code}" applied successfully!`,
    };
  };

  const removeCoupon = () => {
    setAppliedCouponCode(null);
  };

  const totalOrderDiscount = autoDiscountAmount + couponDiscountAmount;
  const taxableAmount = Math.max(0, cartSubtotal - totalOrderDiscount);
  const cartGstAmount = Math.round(taxableAmount * 0.05); // Standard 5% GST for apparel
  const deliveryFee = cartSubtotal > 0 ? settings.shippingCharges : 0;
  const cartTotalAmount = Math.max(0, taxableAmount + cartGstAmount + deliveryFee);

  // Cart Management
  const addToCart = (
    product: Product,
    size?: string,
    quantity: number = 1,
    color?: string,
    colorImage?: string
  ): { success: boolean; message: string } => {
    // Mandatory Account Login Check per user request
    if (!userProfile.isLoggedIn) {
      setIsLoginOpen(true);
      return { success: false, message: 'Please login to add items to your cart' };
    }

    // Size logic:
    const isFreeSize =
      !product.sizes ||
      product.sizes.length === 0 ||
      (product.sizes.length === 1 &&
        ['free size', 'freesize', 'free-size', 'free'].includes(product.sizes[0].trim().toLowerCase()));

    const targetSize = isFreeSize
      ? 'Free size'
      : (size || product.defaultSize || product.sizes?.[0] || 'Standard');
    const targetColor = color || product.color || product.colorOptions?.[0]?.name;
    const targetVariant = product.colorOptions?.find(
      (c) => c.name.toLowerCase() === (targetColor || '').toLowerCase()
    );
    const targetImage =
      colorImage ||
      targetVariant?.images?.[0] ||
      targetVariant?.image ||
      product.mainImage;

    const targetPrice = targetVariant?.price ?? product.price;
    const targetMrp = targetVariant?.mrp ?? product.mrp;
    const targetSku = targetVariant?.sku ?? product.sku;

    // Check size stock for this color variant if specified, otherwise fall back to product stock
    const availableStock =
      targetVariant?.stockBySize?.[targetSize] ??
      (isFreeSize ? (targetVariant?.stockBySize?.['Free size'] ?? product.stockBySize?.['Free size']) : undefined) ??
      product.stockBySize?.[targetSize] ??
      10;

    if (availableStock <= 0) {
      return {
        success: false,
        message: isFreeSize
          ? `Free size${targetColor ? ` in ${targetColor}` : ''} is currently out of stock.`
          : `Size ${targetSize}${targetColor ? ` in ${targetColor}` : ''} is currently out of stock.`,
      };
    }

    setCart((prevCart) => {
      const existingIndex = prevCart.findIndex(
        (item) =>
          item.productId === product.id &&
          item.selectedSize === targetSize &&
          (item.selectedColor || '') === (targetColor || '')
      );

      if (existingIndex > -1) {
        const updated = [...prevCart];
        const newQty = updated[existingIndex].quantity + quantity;
        updated[existingIndex].quantity = Math.min(newQty, availableStock);
        return updated;
      } else {
        return [
          ...prevCart,
          {
            productId: product.id,
            product: {
              ...product,
              price: targetPrice,
              mrp: targetMrp,
              sku: targetSku,
              mainImage: targetImage,
              color: targetColor,
            },
            selectedSize: targetSize,
            selectedColor: targetColor,
            selectedColorImage: targetImage,
            variantSku: targetSku,
            variantPrice: targetPrice,
            quantity: Math.min(quantity, availableStock),
          },
        ];
      }
    });

    const formatSizeLabel = (sz: string) => {
      const clean = sz.trim().toUpperCase();
      const map: Record<string, string> = {
        XS: 'XS-36',
        S: 'S-38',
        M: 'M-40',
        L: 'L-42',
        XL: 'XL-44',
        XXL: 'XXL-46',
        '2XL': 'XXL-46',
        '3XL': '3XL-48',
        '4XL': '4XL-50',
      };
      return map[clean] || clean;
    };

    setLastAddedItem({
      product,
      size: targetSize,
      formattedSize: formatSizeLabel(targetSize),
      color: targetColor,
      colorImage: targetImage,
      price: targetPrice,
      sku: targetSku || product.sku,
    });
    setCartDrawerView('added-notification');

    return {
      success: true,
      message: `Added ${product.name} (${targetColor ? `${targetColor} / ` : ''}Size: ${targetSize}) to your shopping bag.`,
    };
  };

  const removeFromCart = (productId: string, size: string, color?: string) => {
    setCart((prev) =>
      prev.filter(
        (item) =>
          !(
            item.productId === productId &&
            item.selectedSize === size &&
            (!color || (item.selectedColor || '') === color)
          )
      )
    );
  };

  const updateCartQuantity = (
    productId: string,
    size: string,
    quantity: number,
    color?: string
  ) => {
    if (quantity <= 0) {
      removeFromCart(productId, size, color);
      return;
    }
    setCart((prev) =>
      prev.map((item) => {
        if (
          item.productId === productId &&
          item.selectedSize === size &&
          (!color || (item.selectedColor || '') === color)
        ) {
          const variant = item.product.colorOptions?.find(
            (c) => c.name.toLowerCase() === (item.selectedColor || '').toLowerCase()
          );
          const maxStock =
            variant?.stockBySize?.[size] ?? item.product.stockBySize?.[size] ?? 20;
          return { ...item, quantity: Math.min(quantity, maxStock) };
        }
        return item;
      })
    );
  };

  const clearCart = () => {
    setCart([]);
  };

  const clearWishlist = () => {
    setWishlist([]);
  };

  const toggleWishlist = (productIdOrKey: string) => {
    // Mandatory Account Login Check per user request
    if (!userProfile.isLoggedIn) {
      setIsLoginOpen(true);
      return;
    }

    setWishlist((prev) => {
      const rawId = productIdOrKey.includes('__') ? productIdOrKey.split('__')[0] : productIdOrKey;
      if (prev.includes(productIdOrKey)) {
        return prev.filter((id) => id !== productIdOrKey && id !== rawId);
      }
      if (prev.includes(rawId)) {
        return prev.filter((id) => id !== rawId && id !== productIdOrKey);
      }
      return [...prev, productIdOrKey];
    });
  };

  const incrementProductViews = (productId: string) => {
    setProducts((prev) =>
      prev.map((p) => (p.id === productId ? { ...p, views: (p.views || 0) + 1 } : p))
    );
  };

  // Helper to restore stock when an order is cancelled or rejected
  const restoreOrderInventory = useCallback((cancelledOrder: Order) => {
    if (!cancelledOrder || !Array.isArray(cancelledOrder.items) || cancelledOrder.items.length === 0) return;
    if ((cancelledOrder as any).inventoryRestored) return;

    setProducts((prev) =>
      prev.map((prod) => {
        const matchingItems = cancelledOrder.items.filter((it) => it.productId === prod.id);
        if (matchingItems.length === 0) return prod;

        const updatedStockBySize = { ...prod.stockBySize };
        const updatedColorOptions = prod.colorOptions ? [...prod.colorOptions] : undefined;
        let restoredTotal = 0;

        matchingItems.forEach((it) => {
          const sizeKey = it.size || 'Free size';
          updatedStockBySize[sizeKey] = (updatedStockBySize[sizeKey] ?? 0) + it.quantity;
          restoredTotal += it.quantity;

          if (updatedColorOptions && it.color) {
            const vIdx = updatedColorOptions.findIndex(
              (v) => v.name.toLowerCase() === it.color!.toLowerCase()
            );
            if (vIdx !== -1) {
              const variant = updatedColorOptions[vIdx];
              const varStock = { ...(variant.stockBySize || {}) };
              varStock[sizeKey] = (varStock[sizeKey] ?? 0) + it.quantity;
              updatedColorOptions[vIdx] = { ...variant, stockBySize: varStock };
            }
          }
        });

        return {
          ...prod,
          stockBySize: updatedStockBySize,
          colorOptions: updatedColorOptions,
          salesCount: Math.max(0, (prod.salesCount || 0) - restoredTotal),
        };
      })
    );

    // Also restore stock atomically in Cloud Firestore
    runTransaction(db, async (transaction) => {
      const uniqueProdIds = Array.from(new Set(cancelledOrder.items.map((i) => i.productId)));
      const snaps = await Promise.all(
        uniqueProdIds.map((pid) => transaction.get(doc(db, 'products', pid)))
      );
      snaps.forEach((snap, idx) => {
        if (!snap.exists()) return;
        const pid = uniqueProdIds[idx];
        const data = snap.data() as Product;
        const matchingItems = cancelledOrder.items.filter((i) => i.productId === pid);
        const updatedStockBySize = { ...(data.stockBySize || {}) };
        const updatedColorOptions = Array.isArray(data.colorOptions) ? [...data.colorOptions] : undefined;
        let restoredCount = 0;

        matchingItems.forEach((it) => {
          const sizeKey = it.size || 'Free size';
          updatedStockBySize[sizeKey] = (updatedStockBySize[sizeKey] ?? 0) + it.quantity;
          restoredCount += it.quantity;
          if (updatedColorOptions && it.color) {
            const vIdx = updatedColorOptions.findIndex(
              (v) => v.name.toLowerCase() === it.color!.toLowerCase()
            );
            if (vIdx !== -1) {
              const variant = updatedColorOptions[vIdx];
              const varStock = { ...(variant.stockBySize || {}) };
              varStock[sizeKey] = (varStock[sizeKey] ?? 0) + it.quantity;
              updatedColorOptions[vIdx] = { ...variant, stockBySize: varStock };
            }
          }
        });

        transaction.set(
          doc(db, 'products', pid),
          cleanForFirestore({
            stockBySize: updatedStockBySize,
            ...(updatedColorOptions ? { colorOptions: updatedColorOptions } : {}),
            salesCount: Math.max(0, (data.salesCount || 0) - restoredCount),
            updatedAt: new Date().toISOString(),
          }),
          { merge: true }
        );
      });
    }).catch((err) => {
      console.debug('Firestore inventory restoration transaction notice:', err);
    });
  }, []);

  // Order Placement with Pre-Order Stock Validation & Atomic Firestore Inventory Transaction
  const placeOrder = (
    customer: CustomerAddress,
    paymentMode: 'COD' | 'Prepaid',
    paymentStatus: 'Paid' | 'Pending',
    paymentDetails?: {
      razorpayPaymentId?: string;
      razorpayOrderId?: string;
      razorpaySignature?: string;
    }
  ): Order => {
    if (!cart || cart.length === 0) {
      throw new Error('Your shopping bag is empty. Please add items before placing an order.');
    }

    // 1. Validate stock and active status for every item in the cart to prevent overselling
    for (const item of cart) {
      const liveProd = products.find((p) => p.id === item.productId) || item.product;
      if (!liveProd || liveProd.published === false || liveProd.inStock === false) {
        throw new Error(`"${item.product.name}" is currently unavailable for purchase.`);
      }
      const targetColor = item.selectedColor || liveProd.color || liveProd.colorOptions?.[0]?.name;
      const targetVariant = liveProd.colorOptions?.find(
        (c) => c.name.toLowerCase() === (targetColor || '').toLowerCase()
      );
      if (targetVariant && Array.isArray(liveProd.inactiveRowKeys)) {
        const rowKey = `${liveProd.id}__${targetVariant.name}`;
        if (liveProd.inactiveRowKeys.includes(rowKey)) {
          throw new Error(`"${liveProd.name}" (${targetVariant.name}) is currently inactive.`);
        }
      }
      const sizeKey = item.selectedSize || 'Free size';
      const availableStock =
        targetVariant?.stockBySize?.[sizeKey] ??
        liveProd.stockBySize?.[sizeKey] ??
        0;
      if (availableStock < item.quantity) {
        throw new Error(
          availableStock <= 0
            ? `"${liveProd.name}" (Size: ${sizeKey}${targetColor ? `, Color: ${targetColor}` : ''}) just went out of stock.`
            : `Only ${availableStock} unit(s) of "${liveProd.name}" (Size: ${sizeKey}) are available in stock.`
        );
      }
    }

    const orderNumber = `#${Math.floor(10000 + Math.random() * 90000)}`;

    const orderItems: OrderItem[] = cart.map((item) => ({
      productId: item.productId,
      name: item.product.name,
      image: item.selectedColorImage || item.product.mainImage,
      size: item.selectedSize,
      color: item.selectedColor,
      quantity: item.quantity,
      price: item.product.price,
    }));

    // Calculate admin-only package parcel specifications automatically based on stacking rules
    const parcel = calculateOrderParcel(orderItems, products);

    // Enforce international export rule: No COD for non-Indian shipments
    const isInternationalOrder = Boolean(customer.country && customer.country.toLowerCase() !== 'india');
    const safePaymentMode = isInternationalOrder ? 'Prepaid' : paymentMode;

    // Prepaid Flat Instant Discount (default ₹50 OFF) & optional COD Handling Fee (default ₹0)
    const configuredPrepaidDiscount = !isInternationalOrder
      ? Math.max(0, Number(settings.prepaidDiscountAmount ?? 50))
      : 0;
    const configuredCodFee = !isInternationalOrder
      ? Math.max(0, Number(settings.codFee ?? settings.codCharges ?? 0))
      : 0;
    const appliedPrepaidDiscount =
      safePaymentMode === 'Prepaid'
        ? Math.min(configuredPrepaidDiscount, Math.max(0, cartTotalAmount - 1))
        : 0;
    const appliedCodFee = safePaymentMode === 'COD' ? configuredCodFee : 0;
    const finalOrderTotal = Math.max(1, cartTotalAmount - appliedPrepaidDiscount + appliedCodFee);

    const activeChannel = settings.shippingChannels?.find((c) => c.id === settings.activeShippingChannelId) || settings.shippingChannels?.[0];
    const defaultCourierTitle = activeChannel?.name || 'Delhivery Direct B2C';
    const waCfg = settings.whatsappSettings;
    const requiresConfirmation =
      safePaymentMode === 'COD'
        ? waCfg?.confirmCodOrders !== false
        : waCfg?.confirmPrepaidOrders !== false;

    const nowIso = new Date().toISOString();
    const nowMs = Date.now();
    // Exact daily 8:00 AM IST cutoff for Prepaid orders (Asia/Kolkata = UTC+05:30)
    const computePrepaid8AmIso = (ms: number): string => {
      const istOffset = 330 * 60 * 1000;
      const istDate = new Date(ms + istOffset);
      const targetDay = istDate.getUTCHours() >= 8 ? istDate.getUTCDate() + 1 : istDate.getUTCDate();
      const targetUtcMs = Date.UTC(istDate.getUTCFullYear(), istDate.getUTCMonth(), targetDay, 8, 0, 0, 0) - istOffset;
      return new Date(targetUtcMs).toISOString();
    };
    const isPrepaidOrder = safePaymentMode === 'Prepaid';
    const isPaidPrepaid = isPrepaidOrder && (paymentStatus === 'Paid' || isInternationalOrder);
    const waAutomationActive = waCfg?.enabled !== false && waCfg?.orderConfirmationEnabled !== false;
    const newOrder: Order = {
      id: orderNumber,
      customer,
      items: orderItems,
      subtotal: cartSubtotal,
      discount: totalOrderDiscount + appliedPrepaidDiscount,
      prepaidDiscount: appliedPrepaidDiscount > 0 ? appliedPrepaidDiscount : undefined,
      codFeeApplied: appliedCodFee > 0 ? appliedCodFee : undefined,
      gst: cartGstAmount,
      deliveryCharge: deliveryFee + appliedCodFee,
      total: finalOrderTotal,
      paymentMode: safePaymentMode,
      paymentStatus: isPaidPrepaid ? 'Paid' : paymentStatus,
      paymentVerified: isPaidPrepaid && Boolean(paymentDetails?.razorpayPaymentId),
      paymentVerifiedAt: isPaidPrepaid && paymentDetails?.razorpayPaymentId ? nowIso : undefined,
      paymentGateway: isPrepaidOrder
        ? String(paymentDetails?.razorpaySignature || '').includes('PAYPAL')
          ? 'paypal'
          : 'razorpay'
        : 'cod',
      paymentReferenceId: paymentDetails?.razorpayPaymentId || paymentDetails?.razorpayOrderId,
      orderStatus: 'NEW',
      codVerificationStatus: isPrepaidOrder ? (isPaidPrepaid ? 'CONFIRMED' : 'UNVERIFIED') : 'UNVERIFIED',
      customerConfirmed: false,
      autoConfirmScheduledAt: isPrepaidOrder ? computePrepaid8AmIso(nowMs) : undefined,
      confirmationDeadlineAt: !isPrepaidOrder ? new Date(nowMs + 48 * 60 * 60 * 1000).toISOString() : undefined,
      needsManualFollowUp: !isPrepaidOrder && requiresConfirmation && !waAutomationActive,
      manualFollowUpReason:
        !isPrepaidOrder && requiresConfirmation && !waAutomationActive
          ? 'WhatsApp automation is OFF — ready for manual confirmation.'
          : undefined,
      inventoryRestored: false,
      reminder23hSent: false,
      whatsappStatus: requiresConfirmation ? 'Pending' : undefined,
      whatsappDeliveryStatus: requiresConfirmation ? 'queued' : undefined,
      confirmationTask: {
        status: isPrepaidOrder
          ? 'prepaid_scheduled_8am'
          : waAutomationActive
          ? 'pending'
          : 'automation_off',
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      selected_courier_name: defaultCourierTitle,
      createdAt: nowIso,
      updatedAt: nowIso,
      syncVersion: 1,
      final_package_weight: parcel.final_package_weight,
      final_package_length: parcel.final_package_length,
      final_package_width: parcel.final_package_width,
      final_package_height: parcel.final_package_height,
      razorpayPaymentId: paymentDetails?.razorpayPaymentId,
      razorpayOrderId: paymentDetails?.razorpayOrderId,
      razorpaySignature: paymentDetails?.razorpaySignature,
    };

    const cartSnapshot = [...cart];

    // Deduct stock by size for each ordered product and specific color variant in local state
    setProducts((prev) =>
      prev.map((prod) => {
        const matchingCartItems = cartSnapshot.filter((c) => c.productId === prod.id);
        if (matchingCartItems.length === 0) return prod;

        const updatedStockBySize = { ...prod.stockBySize };
        const updatedColorOptions = prod.colorOptions ? [...prod.colorOptions] : undefined;
        let salesAdded = 0;

        matchingCartItems.forEach((c) => {
          const currentStock = updatedStockBySize[c.selectedSize] ?? 0;
          updatedStockBySize[c.selectedSize] = Math.max(0, currentStock - c.quantity);
          salesAdded += c.quantity;

          if (updatedColorOptions && c.selectedColor) {
            const vIdx = updatedColorOptions.findIndex(
              (v) => v.name.toLowerCase() === c.selectedColor!.toLowerCase()
            );
            if (vIdx !== -1) {
              const variant = updatedColorOptions[vIdx];
              const varStock = { ...(variant.stockBySize || {}) };
              varStock[c.selectedSize] = Math.max(0, (varStock[c.selectedSize] ?? 0) - c.quantity);
              updatedColorOptions[vIdx] = { ...variant, stockBySize: varStock };
            }
          }
        });

        return {
          ...prod,
          stockBySize: updatedStockBySize,
          colorOptions: updatedColorOptions,
          salesCount: (prod.salesCount || 0) + salesAdded,
        };
      })
    );

    // DATABASE-FIRST ORDER CREATION:
    // 1. Save immediately in local state and Cloud Firestore (never dependent on Meta WhatsApp API)
    const orderDocId = newOrder.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
    setOrders((prev) => [newOrder, ...prev]);

    const firestorePersistPromise = runTransaction(db, async (transaction) => {
      const uniqueProdIds = Array.from(new Set(cartSnapshot.map((c) => c.productId)));
      const prodSnaps = await Promise.all(
        uniqueProdIds.map((pid) => transaction.get(doc(db, 'products', pid)))
      );

      prodSnaps.forEach((snap, idx) => {
        if (!snap.exists()) return;
        const pid = uniqueProdIds[idx];
        const data = snap.data() as Product;
        const matchingItems = cartSnapshot.filter((c) => c.productId === pid);
        const updatedStockBySize = { ...(data.stockBySize || {}) };
        const updatedColorOptions = Array.isArray(data.colorOptions) ? [...data.colorOptions] : undefined;
        let salesAdded = 0;

        matchingItems.forEach((c) => {
          const currentStock = updatedStockBySize[c.selectedSize] ?? 0;
          if (currentStock < c.quantity) {
            throw new Error(`Insufficient stock in Firestore for ${data.name} (${c.selectedSize}).`);
          }
          updatedStockBySize[c.selectedSize] = Math.max(0, currentStock - c.quantity);
          salesAdded += c.quantity;

          if (updatedColorOptions && c.selectedColor) {
            const vIdx = updatedColorOptions.findIndex(
              (v) => v.name.toLowerCase() === c.selectedColor!.toLowerCase()
            );
            if (vIdx !== -1) {
              const variant = updatedColorOptions[vIdx];
              const varStock = { ...(variant.stockBySize || {}) };
              const curVarStock = varStock[c.selectedSize] ?? currentStock;
              if (curVarStock < c.quantity) {
                throw new Error(`Insufficient variant stock for ${data.name} (${c.selectedColor} / ${c.selectedSize}).`);
              }
              varStock[c.selectedSize] = Math.max(0, curVarStock - c.quantity);
              updatedColorOptions[vIdx] = { ...variant, stockBySize: varStock };
            }
          }
        });

        transaction.set(
          doc(db, 'products', pid),
          cleanForFirestore({
            stockBySize: updatedStockBySize,
            ...(updatedColorOptions ? { colorOptions: updatedColorOptions } : {}),
            salesCount: (data.salesCount || 0) + salesAdded,
            updatedAt: new Date().toISOString(),
          }),
          { merge: true }
        );
      });

      transaction.set(doc(db, 'orders', orderDocId), cleanForFirestore(newOrder), { merge: true });
    }).catch(() => {
      // Fallback order write if product docs were not yet seeded in Firestore
      return setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(newOrder), { merge: true }).catch(() => {});
    });

    // 2. Non-blocking backend persistence + optional WhatsApp confirmation task (Meta API outage never blocks checkout)
    void firestorePersistPromise.finally(() => {
      fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newOrder),
      })
        .then((r) => r.json())
        .then((res) => {
          if (res?.success && res.order) {
            const enrichedOrder: Order = res.order;
            setOrders((prev) => prev.map((o) => (o.id === enrichedOrder.id ? { ...o, ...enrichedOrder } : o)));
            setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(enrichedOrder), { merge: true }).catch(() => {});
          }
        })
        .catch(() => {});
    });
    // Increment coupon usedCount if a coupon was applied
    if (appliedCoupon) {
      setCoupons((prev) =>
        prev.map((c) => {
          if (c.id !== appliedCoupon.id) return c;
          const updatedCoupon = { ...c, usedCount: (c.usedCount || 0) + 1 };
          setDoc(doc(db, 'coupons', updatedCoupon.id), cleanForFirestore(updatedCoupon), { merge: true }).catch(() => {});
          return updatedCoupon;
        })
      );
      setAppliedCouponCode(null);
    }

    // Save customer address to userProfile & Firestore customers collection
    if (userProfile.isLoggedIn && customer.pincode && customer.house) {
      const cleanPhone = normalizeMobile(customer.mobile || userProfile.mobileOrEmail) || userProfile.mobileOrEmail;
      const existingAddrs = userProfile.savedAddresses || [];
      const alreadySaved = existingAddrs.some(
        (a) => a.pincode === customer.pincode && (a.house || '').toLowerCase() === (customer.house || '').toLowerCase()
      );
      const nextAddresses = alreadySaved ? existingAddrs : [customer, ...existingAddrs];
      const nextProfile: UserProfile = {
        ...userProfile,
        name: customer.name || userProfile.name,
        savedAddresses: nextAddresses,
      };
      setUserProfile(nextProfile);
      const custDocId = nextProfile.customerId || `CUST-${cleanPhone.slice(-6)}`;
      setDoc(
        doc(db, 'customers', custDocId),
        cleanForFirestore({
          id: custDocId,
          name: nextProfile.name || customer.name || 'Valued Customer',
          phone: cleanPhone,
          mobile: cleanPhone,
          email: customer.email || '',
          city: customer.city || '',
          state: customer.state || '',
          pincode: customer.pincode || '',
          savedAddresses: nextAddresses,
          updatedAt: new Date().toISOString(),
        }),
        { merge: true }
      ).catch(() => {});
    }

    // Save sanitized order for customer confirmation display
    setLastConfirmedOrder(sanitizeOrderForCustomer(newOrder));
    clearCart();
    return newOrder;
  };

  const trackOrder = (orderId: string): Order | undefined => {
    const cleanId = orderId.trim().toLowerCase().replace('#', '');
    const found = orders.find(
      (o) =>
        o.id.toLowerCase().replace('#', '') === cleanId ||
        o.customer.mobile === cleanId ||
        o.awb_number?.toLowerCase() === cleanId ||
        o.shipmozo?.awb?.toLowerCase() === cleanId
    );
    return found ? sanitizeOrderForCustomer(found) : undefined;
  };

  // Contact form submission (persisted to local state & Cloud Firestore inquiries collection)
  const submitContactForm = (name: string, mobile: string, email: string, message: string) => {
    const newMessage: ContactMessage = {
      id: `msg-${Date.now()}`,
      name,
      mobile,
      email,
      message,
      createdAt: new Date().toISOString(),
      status: 'New',
    };
    setContactMessages((prev) => [newMessage, ...prev]);
    setDoc(doc(db, 'inquiries', newMessage.id), cleanForFirestore(newMessage), { merge: true }).catch(() => {});
  };

  // Stock Notification ("Notify Me") submission persisted to localStorage & Cloud Firestore
  const submitStockNotification = async (
    productId: string,
    productName: string,
    size: string,
    color?: string,
    contact?: string
  ): Promise<boolean> => {
    const cleanContact = (contact || userProfile.mobileOrEmail || '').trim();
    if (!productId || !cleanContact) return false;
    const nowIso = new Date().toISOString();
    const record = {
      id: `notif-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      productId,
      productName: productName || 'Product',
      size: size || 'ALL',
      color: color || '',
      contact: cleanContact,
      mobile: cleanContact,
      createdAt: nowIso,
      status: 'pending',
    };
    try {
      const saved = localStorage.getItem('redmode_notify_me_list');
      const list = saved ? JSON.parse(saved) : [];
      const next = [record, ...(Array.isArray(list) ? list : [])];
      localStorage.setItem('redmode_notify_me_list', JSON.stringify(next));
    } catch {}
    try {
      await setDoc(doc(db, 'stock_notifications', record.id), cleanForFirestore(record), { merge: true });
    } catch (err) {
      console.debug('Firestore stock_notifications write notice:', err);
    }
    return true;
  };

  const resolveMessage = (id: string) => {
    setContactMessages((prev) =>
      prev.map((m) => {
        if (m.id !== id) return m;
        const updated = { ...m, status: 'Resolved' as const };
        setDoc(doc(db, 'inquiries', id), cleanForFirestore(updated), { merge: true }).catch(() => {});
        return updated;
      })
    );
  };

  // Customer Mobile OTP Authentication (No password, no username, no guest checkout)
  const normalizeMobile = (phone: string = ''): string => {
    const digits = (phone || '').replace(/\D/g, '');
    if (digits.length === 12 && digits.startsWith('91')) {
      return digits.slice(2);
    }
    return digits.slice(-10);
  };

  const sendCustomerOtp = async (
    rawMobile: string
  ): Promise<{ success: boolean; message: string; simulated?: boolean }> => {
    const mobile = normalizeMobile(rawMobile);
    if (!mobile || mobile.length !== 10 || !/^[6-9]\d{9}$/.test(mobile)) {
      return { success: false, message: 'Please enter a valid 10-digit Indian mobile number.' };
    }

    try {
      const res = await fetch('/api/otp/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
        body: JSON.stringify({
          mobile,
          purpose: 'customer',
        }),
      });
      const rawText = await res.text();
      let data: any = null;
      if (rawText && rawText.trim().startsWith('{')) {
        try {
          data = JSON.parse(rawText);
        } catch {}
      }

      if (res.ok && data && data.success) {
        if (data.challengeToken) {
          otpChallengeTokensRef.current[mobile] = String(data.challengeToken);
        }
        return {
          success: true,
          simulated: false,
          message: data.message || `OTP sent to +91 ${mobile}`,
        };
      }

      return {
        success: false,
        message: data?.message || 'Unable to send OTP at the moment. Please try again shortly.',
      };
    } catch (err: any) {
      return {
        success: false,
        message: 'Network error while requesting OTP. Please check your internet connection and try again.',
      };
    }
  };

  const verifyCustomerOtp = async (
    rawMobile: string,
    otpInput: string,
    saveForThisDevice: boolean = true
  ): Promise<{ success: boolean; message: string }> => {
    const mobile = normalizeMobile(rawMobile);
    const cleanOtp = (otpInput || '').replace(/\D/g, '').trim();

    if (cleanOtp.length !== 6) {
      return { success: false, message: 'Invalid OTP code. Please enter the 6-digit code received on your phone.' };
    }

    try {
      const challengeToken = otpChallengeTokensRef.current[mobile] || '';
      const res = await fetch('/api/otp/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
        body: JSON.stringify({
          mobile,
          otp: cleanOtp,
          purpose: 'customer',
          challengeToken,
          saveForThisDevice,
        }),
      });
      const data = await res.json().catch(() => null);

      if (!res.ok || !data?.success || data?.verified === false) {
        return {
          success: false,
          message: data?.message || 'Incorrect or expired OTP code. Please verify and try again.',
        };
      }

      if (data.customerToken) {
        setCustomerSessionToken(String(data.customerToken));
      }

      // Single-use OTP: clear stored challenge token after successful verification
      delete otpChallengeTokensRef.current[mobile];
    } catch (err: any) {
      return {
        success: false,
        message: 'Unable to verify OTP with server. Please check your connection and try again.',
      };
    }

    // Find existing customer name and addresses from previous orders
    const previousOrder = orders.find((o) => normalizeMobile(o.customer?.mobile || o.customer?.phone) === mobile);
    const customerName = previousOrder?.customer?.name || userProfile.name || 'Valued Customer';
    const savedAddresses = userProfile.savedAddresses || [];

    if (previousOrder?.customer && !savedAddresses.some((a) => a.pincode === previousOrder.customer.pincode && a.house === previousOrder.customer.house)) {
      savedAddresses.unshift(previousOrder.customer);
    }

    const updatedProfile: UserProfile = {
      mobileOrEmail: mobile,
      mobile,
      name: customerName,
      isLoggedIn: true,
      savedAddresses,
      savedForThisDevice: saveForThisDevice,
      customerId: `CUST-${mobile.slice(-6)}`,
      createdAt: userProfile.createdAt || new Date().toISOString(),
    };

    setUserProfile(updatedProfile);
    if (saveForThisDevice) {
      localStorage.setItem('redmode_user', JSON.stringify(updatedProfile));
      sessionStorage.removeItem('redmode_user_session');
    } else {
      sessionStorage.setItem('redmode_user_session', JSON.stringify(updatedProfile));
      localStorage.removeItem('redmode_user');
    }

    // Sync customer profile with Cloud Firestore `customers` collection
    const custDocId = updatedProfile.customerId || `CUST-${mobile.slice(-6)}`;
    getDoc(doc(db, 'customers', custDocId))
      .then((snap) => {
        if (snap.exists()) {
          const data = snap.data();
          const mergedAddresses = Array.isArray(data?.savedAddresses) && data.savedAddresses.length > 0
            ? data.savedAddresses
            : updatedProfile.savedAddresses;
          const hydrated: UserProfile = {
            ...updatedProfile,
            name: data?.name && data.name !== 'Valued Customer' ? data.name : updatedProfile.name,
            savedAddresses: mergedAddresses,
          };
          setUserProfile(hydrated);
        } else {
          setDoc(
            doc(db, 'customers', custDocId),
            cleanForFirestore({
              id: custDocId,
              name: updatedProfile.name || 'Valued Customer',
              phone: mobile,
              mobile,
              savedAddresses: updatedProfile.savedAddresses,
              createdAt: updatedProfile.createdAt,
              updatedAt: new Date().toISOString(),
            }),
            { merge: true }
          ).catch(() => {});
        }
      })
      .catch(() => {});

    return { success: true, message: 'Mobile verified successfully! Customer Account active.' };
  };

  const loginUser = (
    mobileOrEmail: string | { name?: string; mobile?: string; email?: string; savedForThisDevice?: boolean },
    name?: string
  ) => {
    const rawMobile =
      typeof mobileOrEmail === 'string'
        ? mobileOrEmail
        : mobileOrEmail.mobile || mobileOrEmail.email || userProfile.mobileOrEmail || '';
    const resolvedName =
      typeof mobileOrEmail === 'string'
        ? name || userProfile.name || 'Valued Customer'
        : mobileOrEmail.name || name || userProfile.name || 'Valued Customer';
    const resolvedSaved =
      typeof mobileOrEmail === 'object' && mobileOrEmail.savedForThisDevice !== undefined
        ? mobileOrEmail.savedForThisDevice
        : true;
    const cleanMobile = normalizeMobile(rawMobile) || rawMobile;
    const updatedProfile: UserProfile = {
      mobileOrEmail: cleanMobile,
      mobile: cleanMobile,
      email: typeof mobileOrEmail === 'object' ? mobileOrEmail.email || userProfile.email : userProfile.email,
      name: resolvedName,
      isLoggedIn: true,
      savedAddresses: userProfile.savedAddresses || [],
      savedForThisDevice: resolvedSaved,
      customerId: `CUST-${cleanMobile.slice(-6)}`,
      createdAt: userProfile.createdAt || new Date().toISOString(),
    };
    setUserProfile(updatedProfile);
    if (resolvedSaved) {
      localStorage.setItem('redmode_user', JSON.stringify(updatedProfile));
      sessionStorage.removeItem('redmode_user_session');
    } else {
      sessionStorage.setItem('redmode_user_session', JSON.stringify(updatedProfile));
      localStorage.removeItem('redmode_user');
    }
    persistCustomerProfileToFirestore(updatedProfile);
  };

  const logoutUser = () => {
    fetch('/api/otp/logout', {
      method: 'POST',
      headers: getCustomerAuthHeaders(false),
      credentials: 'include',
    }).catch(() => {});
    clearCustomerSessionToken();
    const clearedProfile: UserProfile = {
      mobileOrEmail: '',
      isLoggedIn: false,
      savedAddresses: [],
      savedForThisDevice: true,
    };
    setUserProfile(clearedProfile);
    localStorage.removeItem('redmode_user');
    sessionStorage.removeItem('redmode_user_session');
  };

  // Hydrate in-memory OTP customer session token from server HttpOnly cookie on reload
  useEffect(() => {
    fetch('/api/otp/session', {
      method: 'GET',
      credentials: 'include',
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data?.authenticated && data?.customerToken) {
          setCustomerSessionToken(String(data.customerToken));
        }
      })
      .catch(() => {});
  }, []);

  const persistCustomerProfileToFirestore = (profile: UserProfile) => {
    if (!profile.isLoggedIn || !profile.mobileOrEmail) return;
    const cleanPhone = normalizeMobile(profile.mobileOrEmail) || profile.mobileOrEmail;
    const custDocId = profile.customerId || `CUST-${cleanPhone.slice(-6)}`;
    setDoc(
      doc(db, 'customers', custDocId),
      cleanForFirestore({
        id: custDocId,
        name: profile.name || 'Valued Customer',
        phone: cleanPhone,
        mobile: cleanPhone,
        mobileOrEmail: profile.mobileOrEmail,
        savedAddresses: profile.savedAddresses || [],
        updatedAt: new Date().toISOString(),
      }),
      { merge: true }
    ).catch(() => {});
  };

  const updateUserProfile = (updates: { name?: string; email?: string; mobileOrEmail?: string }) => {
    setUserProfile((prev) => {
      const next: UserProfile = {
        ...prev,
        ...(updates.name !== undefined ? { name: updates.name } : {}),
        ...(updates.mobileOrEmail !== undefined ? { mobileOrEmail: updates.mobileOrEmail } : {}),
      };
      if ( updates.email !== undefined && next.savedAddresses.length > 0 ) {
        next.savedAddresses = next.savedAddresses.map((a, idx) =>
          idx === 0 ? { ...a, email: updates.email } : a
        );
      }
      persistCustomerProfileToFirestore(next);
      return next;
    });
  };

  const saveCustomerAddress = (address: CustomerAddress, index?: number) => {
    setUserProfile((prev) => {
      const list = [...(prev.savedAddresses || [])];
      if (typeof index === 'number' && index >= 0 && index < list.length) {
        list[index] = address;
      } else {
        list.unshift(address);
      }
      const next: UserProfile = {
        ...prev,
        name: prev.name === 'Valued Customer' && address.name ? address.name : prev.name,
        savedAddresses: list,
      };
      persistCustomerProfileToFirestore(next);
      return next;
    });
  };

  const deleteCustomerAddress = (index: number) => {
    setUserProfile((prev) => {
      const list = (prev.savedAddresses || []).filter((_, i) => i !== index);
      const next: UserProfile = {
        ...prev,
        savedAddresses: list,
      };
      persistCustomerProfileToFirestore(next);
      return next;
    });
  };

  const cancelCustomerOrder = (
    orderId: string,
    reason: string = 'Cancelled by customer'
  ): { success: boolean; message: string } => {
    const target = orders.find((o) => o.id === orderId);
    if (!target) {
      return { success: false, message: 'Order not found.' };
    }
    const nonCancellableStatuses = ['Shipped', 'SHIPPED', 'Out for Delivery', 'Delivered', 'DELIVERED', 'Cancelled', 'CANCELLED'];
    if (nonCancellableStatuses.includes(target.orderStatus)) {
      return {
        success: false,
        message: `Order ${orderId} cannot be cancelled because its status is "${target.orderStatus}".`,
      };
    }
    restoreOrderInventory(target);
    const nowIso = new Date().toISOString();
    const updatedOrder: Order = {
      ...target,
      orderStatus: 'Cancelled',
      activityLog: [
        {
          id: `act-${Date.now()}`,
          timestamp: nowIso,
          title: 'Order Cancelled by Customer',
          description: reason,
          source: 'customer',
        },
        ...(target.activityLog || []),
      ],
      ...( { inventoryRestored: true } as any ),
    };
    setOrders((prev) => prev.map((o) => (o.id === orderId ? updatedOrder : o)));
    persistOrderUpdate(updatedOrder);
    return { success: true, message: `Order ${orderId} has been cancelled and stock has been restored.` };
  };

  const updateCustomerOrderBeforeDispatch = async (
    orderId: string,
    updates: {
      customer?: Partial<CustomerAddress>;
      items?: Array<{ index: number; size: string; color?: string; image?: string }>;
    },
    requesterMobile?: string
  ): Promise<{ success: boolean; message: string; order?: Order }> => {
    const target = orders.find((o) => o.id === orderId);
    if (!target) {
      return { success: false, message: 'Order not found.' };
    }

    if (!isOrderModifiableBeforeDispatch(target)) {
      return {
        success: false,
        message: `Order ${orderId} cannot be updated because the parcel has already been dispatched (${target.orderStatus}).`,
      };
    }

    const ownerPhone = normalizeIndianPhone(target.accountMobile || target.customer?.mobile || target.customer?.phone || '');
    const actorPhone = normalizeIndianPhone(requesterMobile || userProfile.mobileOrEmail || userProfile.mobile || '');
    if (!actorPhone || (ownerPhone && ownerPhone !== actorPhone)) {
      return {
        success: false,
        message: 'Please sign in with the mobile number used for this order to make changes.',
      };
    }

    const changes: string[] = [];
    const stockAdjustments: Array<{
      productId: string;
      oldSize: string;
      oldColor?: string;
      newSize: string;
      newColor?: string;
      quantity: number;
    }> = [];

    // 1. Validate & prepare item size/color updates
    const nextItems = target.items.map((it) => ({ ...it }));
    if (Array.isArray(updates.items) && updates.items.length > 0) {
      for (const patch of updates.items) {
        const idx = patch.index;
        if (idx < 0 || idx >= nextItems.length) continue;
        const orig = nextItems[idx];
        const newSize = (patch.size || orig.size || 'Free size').trim();
        const newColor = patch.color !== undefined ? patch.color.trim() : orig.color;

        const sizeChanged = newSize !== orig.size;
        const colorChanged =
          (newColor || '').toLowerCase() !== (orig.color || '').toLowerCase();

        if (!sizeChanged && !colorChanged) continue;

        // Verify live stock for newly selected variant/size
        const prod = products.find((p) => p.id === orig.productId);
        let resolvedImage = patch.image || orig.image;
        if (prod) {
          const matchedVariant =
            newColor && Array.isArray(prod.colorOptions)
              ? prod.colorOptions.find((c) => c.name.toLowerCase() === newColor.toLowerCase())
              : undefined;
          if (matchedVariant?.image) resolvedImage = matchedVariant.image;
          else if (matchedVariant?.images?.[0]) resolvedImage = matchedVariant.images[0];

          const stockSource =
            matchedVariant?.stockBySize && Object.keys(matchedVariant.stockBySize).length > 0
              ? matchedVariant.stockBySize
              : prod.stockBySize || {};
          if (stockSource[newSize] !== undefined && Number(stockSource[newSize]) < orig.quantity) {
            return {
              success: false,
              message: `Sorry, ${orig.name} (${newSize}${newColor ? ` / ${newColor}` : ''}) does not have enough stock available.`,
            };
          }
        }

        stockAdjustments.push({
          productId: orig.productId,
          oldSize: orig.size || 'Free size',
          oldColor: orig.color,
          newSize,
          newColor: newColor || undefined,
          quantity: orig.quantity,
        });

        const diffParts: string[] = [];
        if (sizeChanged) diffParts.push(`Size ${orig.size} → ${newSize}`);
        if (colorChanged) diffParts.push(`Color ${orig.color || 'Default'} → ${newColor}`);
        changes.push(`${orig.name}: ${diffParts.join(', ')}`);

        nextItems[idx] = {
          ...orig,
          size: newSize,
          color: newColor || undefined,
          image: resolvedImage,
        };
      }
    }

    // 2. Validate & prepare address update
    let nextCustomer = { ...target.customer };
    if (updates.customer) {
      const mergedAddr: CustomerAddress = {
        ...nextCustomer,
        ...updates.customer,
        name: String(updates.customer.name ?? nextCustomer.name ?? '').trim(),
        mobile: normalizeIndianPhone(updates.customer.mobile || updates.customer.phone || nextCustomer.mobile),
        house: String(updates.customer.house ?? updates.customer.address ?? nextCustomer.house ?? '').trim(),
        street: String(updates.customer.street ?? nextCustomer.street ?? '').trim(),
        landmark: String(updates.customer.landmark ?? nextCustomer.landmark ?? '').trim(),
        city: String(updates.customer.city ?? nextCustomer.city ?? '').trim(),
        state: String(updates.customer.state ?? nextCustomer.state ?? '').trim(),
        pincode: String(updates.customer.pincode ?? nextCustomer.pincode ?? '').trim(),
        country: String(updates.customer.country ?? nextCustomer.country ?? 'India').trim() || 'India',
      };
      mergedAddr.phone = mergedAddr.mobile;
      mergedAddr.address = mergedAddr.house;
      nextCustomer = mergedAddr;
      changes.push(`Updated delivery address (${mergedAddr.city}, ${mergedAddr.state} - ${mergedAddr.pincode})`);
    }

    if (changes.length === 0) {
      return { success: false, message: 'No changes detected to save.' };
    }

    // 3. Call authoritative server endpoint first (checks live pre-dispatch status on server)
    let serverUpdatedOrder: Order | null = null;
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/customer-update`, {
        method: 'PATCH',
        headers: getAdminSessionToken() ? buildAdminAuthHeaders(true) : getCustomerAuthHeaders(true),
        credentials: 'include',
        body: JSON.stringify({
          customer: updates.customer ? nextCustomer : undefined,
          items: updates.items,
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.status === 409 || res.status === 403 || res.status === 401 || res.status === 400) {
        return {
          success: false,
          message: data?.message || 'Unable to update this order.',
        };
      }
      if (res.ok && data?.success && data?.order) {
        serverUpdatedOrder = data.order as Order;
      }
    } catch {
      // Allow local/Firestore fallback if backend cache doesn't have this order yet
    }

    const nowIso = new Date().toISOString();
    const summary = changes.join(' | ');
    const finalOrder: Order = serverUpdatedOrder || {
      ...target,
      accountMobile: target.accountMobile || ownerPhone || actorPhone,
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
        ...(target.activityLog || []),
      ],
    };

    // 4. Adjust inventory for any changed size/color (restore old, deduct new) in state + Cloud Firestore
    if (stockAdjustments.length > 0) {
      setProducts((prev) =>
        prev.map((prod) => {
          const relevant = stockAdjustments.filter((adj) => adj.productId === prod.id);
          if (relevant.length === 0) return prod;

          const updatedStockBySize = { ...(prod.stockBySize || {}) };
          const updatedColorOptions = Array.isArray(prod.colorOptions)
            ? prod.colorOptions.map((c) => ({ ...c, stockBySize: c.stockBySize ? { ...c.stockBySize } : undefined }))
            : undefined;

          relevant.forEach((adj) => {
            if (updatedStockBySize[adj.oldSize] !== undefined) {
              updatedStockBySize[adj.oldSize] = Number(updatedStockBySize[adj.oldSize] || 0) + adj.quantity;
            }
            if (updatedStockBySize[adj.newSize] !== undefined) {
              updatedStockBySize[adj.newSize] = Math.max(0, Number(updatedStockBySize[adj.newSize] || 0) - adj.quantity);
            }
            if (updatedColorOptions) {
              if (adj.oldColor) {
                const oldIdx = updatedColorOptions.findIndex(
                  (v) => v.name.toLowerCase() === adj.oldColor!.toLowerCase()
                );
                if (oldIdx !== -1 && updatedColorOptions[oldIdx].stockBySize) {
                  const s = updatedColorOptions[oldIdx].stockBySize!;
                  s[adj.oldSize] = Number(s[adj.oldSize] || 0) + adj.quantity;
                }
              }
              if (adj.newColor) {
                const newIdx = updatedColorOptions.findIndex(
                  (v) => v.name.toLowerCase() === adj.newColor!.toLowerCase()
                );
                if (newIdx !== -1 && updatedColorOptions[newIdx].stockBySize) {
                  const s = updatedColorOptions[newIdx].stockBySize!;
                  s[adj.newSize] = Math.max(0, Number(s[adj.newSize] || 0) - adj.quantity);
                }
              }
            }
          });

          return {
            ...prod,
            stockBySize: updatedStockBySize,
            colorOptions: updatedColorOptions,
          };
        })
      );

      // Mirror stock swap atomically in Cloud Firestore
      runTransaction(db, async (transaction) => {
        const uniquePids = Array.from(new Set(stockAdjustments.map((a) => a.productId)));
        const snaps = await Promise.all(uniquePids.map((pid) => transaction.get(doc(db, 'products', pid))));
        snaps.forEach((snap, idx) => {
          if (!snap.exists()) return;
          const pid = uniquePids[idx];
          const data = snap.data() as Product;
          const relevant = stockAdjustments.filter((a) => a.productId === pid);
          const updatedStockBySize = { ...(data.stockBySize || {}) };
          const updatedColorOptions = Array.isArray(data.colorOptions)
            ? data.colorOptions.map((c) => ({ ...c, stockBySize: c.stockBySize ? { ...c.stockBySize } : undefined }))
            : undefined;

          relevant.forEach((adj) => {
            if (updatedStockBySize[adj.oldSize] !== undefined) {
              updatedStockBySize[adj.oldSize] = Number(updatedStockBySize[adj.oldSize] || 0) + adj.quantity;
            }
            if (updatedStockBySize[adj.newSize] !== undefined) {
              updatedStockBySize[adj.newSize] = Math.max(0, Number(updatedStockBySize[adj.newSize] || 0) - adj.quantity);
            }
            if (updatedColorOptions) {
              if (adj.oldColor) {
                const oldIdx = updatedColorOptions.findIndex(
                  (v) => v.name.toLowerCase() === adj.oldColor!.toLowerCase()
                );
                if (oldIdx !== -1 && updatedColorOptions[oldIdx].stockBySize) {
                  const s = updatedColorOptions[oldIdx].stockBySize!;
                  s[adj.oldSize] = Number(s[adj.oldSize] || 0) + adj.quantity;
                }
              }
              if (adj.newColor) {
                const newIdx = updatedColorOptions.findIndex(
                  (v) => v.name.toLowerCase() === adj.newColor!.toLowerCase()
                );
                if (newIdx !== -1 && updatedColorOptions[newIdx].stockBySize) {
                  const s = updatedColorOptions[newIdx].stockBySize!;
                  s[adj.newSize] = Math.max(0, Number(s[adj.newSize] || 0) - adj.quantity);
                }
              }
            }
          });

          const patchPayload: any = { stockBySize: updatedStockBySize };
          if (updatedColorOptions) patchPayload.colorOptions = updatedColorOptions;
          transaction.update(doc(db, 'products', pid), patchPayload);
        });
      }).catch((err) => {
        console.debug('Firestore variant stock swap skipped/offline:', err);
      });
    }

    // 5. Update state & persist to Cloud Firestore + server cache
    setOrders((prev) => prev.map((o) => (o.id === orderId ? finalOrder : o)));
    if (serverUpdatedOrder) {
      try {
        const orderDocId = finalOrder.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
        setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(finalOrder), { merge: true }).catch(() => {});
      } catch {}
    } else {
      persistOrderUpdate(finalOrder);
    }

    return {
      success: true,
      order: finalOrder,
      message: `Order ${orderId} updated successfully (${summary}).`,
    };
  };

  const submitCustomerReturnRequest = (data: {
    orderId: string;
    productName: string;
    productImage?: string;
    size: string;
    quantity: number;
    reason: string;
    refundAmount: number;
  }): { success: boolean; message: string; returnRequest?: ReturnRequest } => {
    const targetOrder = orders.find((o) => o.id === data.orderId);
    if (!targetOrder) {
      return { success: false, message: 'Order not found.' };
    }
    const nowIso = new Date().toISOString();
    const newReturn: ReturnRequest = {
      id: `ret-${Date.now()}`,
      orderId: data.orderId,
      customerName: targetOrder.customer?.name || userProfile.name || 'Customer',
      customerPhone: targetOrder.customer?.mobile || targetOrder.customer?.phone || userProfile.mobileOrEmail,
      customerEmail: targetOrder.customer?.email || '',
      productName: data.productName,
      productImage: data.productImage,
      size: data.size,
      quantity: data.quantity,
      reason: data.reason,
      requestDate: nowIso,
      status: 'Requested',
      refundAmount: data.refundAmount,
      history: [
        {
          status: 'Requested',
          timestamp: nowIso,
          note: `Customer requested return/exchange: ${data.reason}`,
        },
      ],
    };

    setReturnsList((prev) => {
      const updated = [newReturn, ...prev];
      try {
        localStorage.setItem('redmode_returns_list', JSON.stringify(updated));
      } catch {}
      return updated;
    });
    setDoc(doc(db, 'returns', newReturn.id), cleanForFirestore(newReturn), { merge: true }).catch(() => {});

    // Also mark order status as Return Requested
    const updatedOrder: Order = {
      ...targetOrder,
      orderStatus: 'Return Requested',
    };
    setOrders((prev) => prev.map((o) => (o.id === data.orderId ? updatedOrder : o)));
    persistOrderUpdate(updatedOrder);

    return {
      success: true,
      message: `Return/Exchange request (${newReturn.id}) submitted successfully.`,
      returnRequest: newReturn,
    };
  };

  const markReviewHelpful = (productId: string, reviewId: string) => {
    setProducts((prev) =>
      prev.map((p) => {
        if (p.id !== productId) return p;
        const updatedReviews = (p.reviews || []).map((r) =>
          r.id === reviewId ? { ...r, helpfulCount: (r.helpfulCount || 0) + 1 } : r
        );
        const updatedProd = { ...p, reviews: updatedReviews };
        setDoc(doc(db, 'products', productId), cleanForFirestore({ reviews: updatedReviews }), { merge: true }).catch(() => {});
        return updatedProd;
      })
    );
  };

  // Admin Actions
  const addProduct = (productData: Omit<Product, 'id' | 'views' | 'salesCount' | 'createdAt'>) => {
    const nowIso = new Date().toISOString();
    const newProduct: Product = {
      ...productData,
      id: (productData as any).id || `prod-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
      published: (productData as any).published !== false,
      inStock: (productData as any).inStock !== false,
      views: 0,
      salesCount: 0,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // 1. Immediately update React state, IndexedDB, and localStorage
    setProducts((prev) => {
      const next = [newProduct, ...prev.filter((p) => p.id !== newProduct.id)];
      idbSet('redmode_products_v2', next).catch(() => {});
      try {
        localStorage.setItem('redmode_products', JSON.stringify(next));
      } catch (e) {
        console.warn('Failed to write products to localStorage:', e);
      }
      return next;
    });

    // 2. Immediately sync the deduplicated, self-contained product record to Cloud Firestore
    // so it goes live across all devices in real time without waiting on local server calls
    ensureCompactProductForFirestore(newProduct)
      .then((compactProd) => {
        const firestorePayload = prepareProductForFirestore(compactProd);
        return setDoc(doc(db, 'products', newProduct.id), firestorePayload, {
          merge: true,
        });
      })
      .catch((err) => {
        console.error('Firestore product create sync error:', err);
      });
    setDoc(
      doc(db, 'settings', 'system_deletions'),
      {
        deletedProductIds: arrayRemove(newProduct.id),
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    ).catch(() => {});

    // 3. Also persist to optional backend API (/api/products) if running
    fetch('/api/products', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...getAdminAuthHeaders() },
      credentials: 'include',
      body: JSON.stringify(newProduct),
    }).catch(() => {});

    logAdminActivity({
      adminId: currentAdminUser.id,
      adminName: currentAdminUser.name,
      role: currentAdminUser.role,
      action: `Created new product listing '${newProduct.name}'`,
      type: 'product_create',
      target: newProduct.id,
    });
  };

  const updateProduct = (id: string, updatedFields: Partial<Product>) => {
    const targetProduct = products.find((p) => p.id === id);
    const nowIso = new Date().toISOString();
    const updatedProd = {
      ...(targetProduct || {}),
      ...updatedFields,
      id,
      published: updatedFields.published !== undefined ? updatedFields.published : (targetProduct?.published !== false),
      inStock: updatedFields.inStock !== undefined ? updatedFields.inStock : (targetProduct?.inStock !== false),
      updatedAt: nowIso,
    } as Product;

    // Permanently delete any removed photo from the local uploaded image library
    if (targetProduct) {
      const oldUrls = collectAllProductImageUrls(targetProduct);
      const newUrls = new Set(collectAllProductImageUrls(updatedProd));
      oldUrls.forEach((oldUrl) => {
        if (!newUrls.has(oldUrl)) {
          deleteSavedUploadedImage(oldUrl);
        }
      });
    }

    setProducts((prev) => {
      const exists = prev.some((p) => p.id === id);
      const next = exists ? prev.map((p) => (p.id === id ? updatedProd : p)) : [updatedProd, ...prev];
      idbSet('redmode_products_v2', next).catch(() => {});
      try {
        localStorage.setItem('redmode_products', JSON.stringify(next));
      } catch (e) {
        console.warn('Failed to write products to localStorage:', e);
      }
      return next;
    });

    // Immediately overwrite the full product document in Cloud Firestore across all devices so deleted photos never linger
    ensureCompactProductForFirestore(updatedProd)
      .then((compactProd) => {
        const firestorePayload = prepareProductForFirestore(compactProd);
        return setDoc(doc(db, 'products', id), firestorePayload);
      })
      .catch((err) => {
        console.error('Firestore product update sync error:', err);
      });

    // Also persist to optional backend API (/api/products) if running
    fetch(`/api/products/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', ...getAdminAuthHeaders() },
      credentials: 'include',
      body: JSON.stringify(updatedProd),
    }).catch(() => {});

    if (targetProduct) {
      logAdminActivity({
        adminId: currentAdminUser.id,
        adminName: currentAdminUser.name,
        role: currentAdminUser.role,
        action: `Updated product '${targetProduct.name}' details & pricing`,
        type: 'product_update',
        target: id,
      });
      addAuditLog(
        `Updated product '${targetProduct.name}' (Price: ₹${updatedProd.price ?? targetProduct.price})`,
        'Product',
        id,
        `Price: ₹${targetProduct.price}, Category: ${targetProduct.category}`,
        `Price: ₹${updatedProd.price ?? targetProduct.price}, Category: ${updatedProd.category ?? targetProduct.category}`
      );
    }
  };

  const deleteProduct = (id: string) => {
    // 0. Permanently purge all photos belonging to this product from the local image library
    const target = products.find((p) => p.id === id);
    if (target) {
      collectAllProductImageUrls(target).forEach((url) => {
        deleteSavedUploadedImage(url);
      });
    }

    // 1. Immediately remove from local reactive state & storage
    setProducts((prev) => {
      const next = prev.filter((p) => p.id !== id);
      idbSet('redmode_products_v2', next).catch(() => {});
      try {
        localStorage.setItem('redmode_products', JSON.stringify(next));
      } catch (e) {}
      return next;
    });

    // 2. Add to deleted IDs blacklist locally so reload never resurrects this item
    setDeletedIds((prev) => {
      const updated = Array.from(new Set([...prev.deletedProductIds, id]));
      try {
        localStorage.setItem('redmode_deleted_product_ids', JSON.stringify(updated));
      } catch {}
      return {
        ...prev,
        deletedProductIds: updated,
      };
    });

    // 3. Delete from backend API and Firestore & append to system_deletions blacklist in cloud
    fetch(`/api/products/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getAdminAuthHeaders(),
      credentials: 'include',
    }).catch(() => {});
    try {
      deleteDoc(doc(db, 'products', id)).catch((err) => {
        console.debug('Firestore product delete doc skipped/offline:', err);
      });
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        {
          deletedProductIds: arrayUnion(id),
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      ).catch((err) => {
        console.debug('Firestore system_deletions update skipped/offline:', err);
      });
    } catch {}

    addAuditLog(`Deleted product ID: ${id}`, 'Product', id);
  };

  const togglePublishProduct = (id: string) => {
    const target = products.find((p) => p.id === id);
    if (!target) return;
    const nextPublished = !target.published;
    setProducts((prev) => prev.map((p) => (p.id === id ? { ...p, published: nextPublished } : p)));
    try {
      setDoc(doc(db, 'products', id), { published: nextPublished }, { merge: true }).catch(() => {});
    } catch {}
  };

  const addCategory = async (nameOrCat: string | Partial<Category>, categoryData?: Partial<Category>): Promise<boolean> => {
    let newCat: Category;
    if (typeof nameOrCat === 'object') {
      const name = nameOrCat.name || 'New Category';
      const slug = (nameOrCat.slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-')).replace(/[^a-z0-9-]/g, '');
      newCat = {
        id: nameOrCat.id || `cat-${Date.now()}`,
        name,
        slug,
        order: nameOrCat.order || categories.length + 1,
        imageUrl: nameOrCat.imageUrl || '',
        bannerUrl: nameOrCat.bannerUrl || '',
        tagline: nameOrCat.tagline || '',
        showOnHome: nameOrCat.showOnHome !== false,
        subcategories: Array.isArray(nameOrCat.subcategories) ? nameOrCat.subcategories : [],
        updatedAt: new Date().toISOString(),
        ...nameOrCat,
      };
    } else {
      const name = nameOrCat;
      const slug = (categoryData?.slug || name.toLowerCase().replace(/[^a-z0-9]+/g, '-')).replace(/[^a-z0-9-]/g, '');
      newCat = {
        id: categoryData?.id || `cat-${Date.now()}`,
        name,
        slug,
        order: categoryData?.order || categories.length + 1,
        imageUrl: categoryData?.imageUrl || '',
        bannerUrl: categoryData?.bannerUrl || '',
        tagline: categoryData?.tagline || '',
        showOnHome: categoryData?.showOnHome !== false,
        subcategories: Array.isArray(categoryData?.subcategories) ? categoryData.subcategories : [],
        updatedAt: new Date().toISOString(),
        ...categoryData,
      };
    }

    setCategories((prev) => {
      const next = [...prev, newCat];
      try {
        localStorage.setItem('redmode_categories', JSON.stringify(next));
      } catch (e) {}
      idbSet('redmode_categories_v2', next).catch(() => {});
      return next;
    });

    try {
      await setDoc(doc(db, 'categories', newCat.id), cleanForFirestore(newCat), { merge: true });
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        {
          deletedCategoryIds: arrayRemove(newCat.id),
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      ).catch(() => {});
      return true;
    } catch (e) {
      console.error('Failed to write new category to Firestore:', e);
      return false;
    }
  };

  const updateCategory = async (categoryOrId: Category | string, partialData?: Partial<Category>): Promise<boolean> => {
    const targetId = typeof categoryOrId === 'string' ? categoryOrId : categoryOrId.id;
    const existing = categories.find((c) => c.id === targetId);
    const nowIso = new Date().toISOString();

    const merged: Category =
      typeof categoryOrId === 'string'
        ? {
            ...(existing || { id: targetId, name: '', slug: targetId, order: 1, subcategories: [] }),
            ...partialData,
            updatedAt: partialData?.updatedAt || nowIso,
            subcategories:
              partialData?.subcategories !== undefined
                ? Array.isArray(partialData.subcategories)
                  ? partialData.subcategories
                  : []
                : Array.isArray(existing?.subcategories)
                ? existing.subcategories
                : [],
          }
        : {
            ...categoryOrId,
            updatedAt: categoryOrId.updatedAt || nowIso,
            subcategories: Array.isArray(categoryOrId.subcategories)
              ? categoryOrId.subcategories
              : Array.isArray(existing?.subcategories)
              ? existing.subcategories
              : [],
          };

    // Update state synchronously for the UI
    setCategories((prev) => {
      const exists = prev.some((c) => c.id === targetId);
      const next = exists ? prev.map((c) => (c.id === targetId ? merged : c)) : [...prev, merged];
      try {
        localStorage.setItem('redmode_categories', JSON.stringify(next));
      } catch (e) {}
      idbSet('redmode_categories_v2', next).catch(() => {});
      return next;
    });

    // Write definitively to Cloud Firestore
    try {
      await setDoc(doc(db, 'categories', targetId), cleanForFirestore(merged), { merge: true });
      console.log(`[Firestore] Category ${targetId} successfully synced to cloud.`);
      return true;
    } catch (err) {
      console.error('Firestore category update error:', err);
      return false;
    }
  };

  const deleteCategory = (id: string) => {
    setCategories((prev) => prev.filter((c) => c.id !== id));
    try {
      deleteDoc(doc(db, 'categories', id)).catch(() => {});
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        {
          deletedCategoryIds: arrayUnion(id),
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      ).catch(() => {});
    } catch {}
  };

  const reorderCategories = async (newOrderedCategories: Category[]): Promise<boolean> => {
    const updated = newOrderedCategories.map((cat, idx) => ({
      ...cat,
      order: idx + 1,
    }));
    setCategories(updated);
    try {
      localStorage.setItem('redmode_categories', JSON.stringify(updated));
    } catch (err) {
      console.warn('localStorage save warning on reorder:', err);
    }
    idbSet('redmode_categories_v2', updated).catch(() => {});

    try {
      await Promise.all(
        updated.map((cat) =>
          setDoc(doc(db, 'categories', cat.id), cleanForFirestore(cat), { merge: true })
        )
      );
      console.log('[Firestore] Reordered categories synced to cloud.');
      return true;
    } catch (err) {
      console.error('Firestore reorder categories sync error:', err);
      return false;
    }
  };

  const addSubcategory = (categoryId: string, subcategory: Omit<Subcategory, 'id'> | Subcategory) => {
    const newSub: Subcategory = {
      id: 'id' in subcategory && subcategory.id ? subcategory.id : `sub-${Date.now()}`,
      name: subcategory.name,
      slug: (subcategory.slug || subcategory.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')).replace(/[^a-z0-9-]/g, ''),
      imageUrl: subcategory.imageUrl || '',
      bannerUrl: subcategory.bannerUrl || '',
      description: subcategory.description || '',
    };
    setCategories((prev) => {
      const next = prev.map((c) => {
        if (c.id === categoryId) {
          const currentSubs = Array.isArray(c.subcategories) ? c.subcategories : [];
          return {
            ...c,
            subcategories: [...currentSubs, newSub],
          };
        }
        return c;
      });

      const updatedCat = next.find((c) => c.id === categoryId);
      if (updatedCat) {
        setDoc(doc(db, 'categories', categoryId), cleanForFirestore(updatedCat)).catch(() => {});
      }

      return next;
    });
  };

  const deleteSubcategory = (categoryId: string, subcategoryId: string) => {
    setCategories((prev) => {
      const next = prev.map((c) => {
        if (c.id === categoryId) {
          const currentSubs = Array.isArray(c.subcategories) ? c.subcategories : [];
          return {
            ...c,
            subcategories: currentSubs.filter((s) => s.id !== subcategoryId),
          };
        }
        return c;
      });

      const updatedCat = next.find((c) => c.id === categoryId);
      if (updatedCat) {
        setDoc(doc(db, 'categories', categoryId), cleanForFirestore(updatedCat)).catch(() => {});
      }

      return next;
    });
  };

  const addSubSubcategory = (
    categoryId: string,
    subcategoryId: string,
    subSub: Omit<Subcategory, 'id'> | Subcategory | string
  ) => {
    const newChild: Subcategory =
      typeof subSub === 'string'
        ? {
            id: `child-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            name: subSub.trim(),
            slug:
              subSub
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, '-')
                .replace(/^-+|-+$/g, '') || `child-${Date.now()}`,
            imageUrl: '',
            bannerUrl: '',
            description: '',
          }
        : {
            id:
              'id' in subSub && subSub.id
                ? subSub.id
                : `child-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
            name: subSub.name,
            slug:
              (subSub.slug || subSub.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')).replace(/^-+|-+$/g, '') ||
              `child-${Date.now()}`,
            imageUrl: subSub.imageUrl || '',
            bannerUrl: subSub.bannerUrl || '',
            description: subSub.description || '',
          };

    setCategories((prev) => {
      const next = prev.map((c) => {
        if (c.id === categoryId) {
          const currentSubs = Array.isArray(c.subcategories) ? c.subcategories : [];
          return {
            ...c,
            subcategories: currentSubs.map((s) => {
              if (s.id === subcategoryId || s.slug === subcategoryId) {
                const currentChildren = Array.isArray(s.subcategories) ? s.subcategories : [];
                return {
                  ...s,
                  subcategories: [...currentChildren, newChild],
                };
              }
              return s;
            }),
          };
        }
        return c;
      });

      const updatedCat = next.find((c) => c.id === categoryId);
      if (updatedCat) {
        setDoc(doc(db, 'categories', categoryId), cleanForFirestore(updatedCat)).catch(() => {});
      }

      return next;
    });
  };

  const deleteSubSubcategory = (categoryId: string, subcategoryId: string, subSubId: string) => {
    setCategories((prev) => {
      const next = prev.map((c) => {
        if (c.id === categoryId) {
          const currentSubs = Array.isArray(c.subcategories) ? c.subcategories : [];
          return {
            ...c,
            subcategories: currentSubs.map((s) => {
              if (s.id === subcategoryId || s.slug === subcategoryId) {
                const currentChildren = Array.isArray(s.subcategories) ? s.subcategories : [];
                return {
                  ...s,
                  subcategories: currentChildren.filter(
                    (child) => child.id !== subSubId && child.slug !== subSubId && child.name !== subSubId
                  ),
                };
              }
              return s;
            }),
          };
        }
        return c;
      });

      const updatedCat = next.find((c) => c.id === categoryId);
      if (updatedCat) {
        setDoc(doc(db, 'categories', categoryId), cleanForFirestore(updatedCat)).catch(() => {});
      }

      return next;
    });
  };

  const addBanner = (bannerData: Omit<HeroBanner, 'id'>) => {
    const newBanner: HeroBanner = {
      ...bannerData,
      id: `banner-${Date.now()}`,
    };
    setBanners((prev) => [...prev, newBanner]);
    try {
      setDoc(doc(db, 'banners', newBanner.id), cleanForFirestore(newBanner), { merge: true }).catch(() => {});
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        { deletedBannerIds: arrayRemove(newBanner.id) },
        { merge: true }
      ).catch(() => {});
    } catch {}
  };

  const updateBanner = (banner: HeroBanner) => {
    setBanners((prev) => prev.map((b) => (b.id === banner.id ? banner : b)));
    try {
      setDoc(doc(db, 'banners', banner.id), cleanForFirestore(banner), { merge: true }).catch(() => {});
    } catch {}
  };

  const deleteBanner = (id: string) => {
    setBanners((prev) => prev.filter((b) => b.id !== id));
    try {
      deleteDoc(doc(db, 'banners', id)).catch(() => {});
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        {
          deletedBannerIds: arrayUnion(id),
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      ).catch(() => {});
    } catch {}
  };

  const addBlog = (blogData: Omit<Blog, 'id' | 'createdAt'>) => {
    const newBlog: Blog = {
      ...blogData,
      id: `blog-${Date.now()}`,
      createdAt: new Date().toISOString(),
    };
    setBlogs((prev) => {
      const next = [newBlog, ...prev];
      try {
        localStorage.setItem('redmode_blogs', JSON.stringify(next));
      } catch {}
      return next;
    });
    try {
      setDoc(doc(db, 'blogs', newBlog.id), cleanForFirestore(newBlog), { merge: true }).catch(() => {});
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        { deletedBlogIds: arrayRemove(newBlog.id), updatedAt: new Date().toISOString() },
        { merge: true }
      ).catch(() => {});
    } catch {}
  };

  const updateBlog = (blog: Blog) => {
    setBlogs((prev) => {
      const next = prev.map((b) => (b.id === blog.id ? blog : b));
      try {
        localStorage.setItem('redmode_blogs', JSON.stringify(next));
      } catch {}
      return next;
    });
    try {
      setDoc(doc(db, 'blogs', blog.id), cleanForFirestore(blog), { merge: true }).catch(() => {});
    } catch {}
  };

  const deleteBlog = (id: string) => {
    setBlogs((prev) => {
      const next = prev.filter((b) => b.id !== id);
      try {
        localStorage.setItem('redmode_blogs', JSON.stringify(next));
      } catch {}
      return next;
    });
    try {
      deleteDoc(doc(db, 'blogs', id)).catch(() => {});
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        { deletedBlogIds: arrayUnion(id), updatedAt: new Date().toISOString() },
        { merge: true }
      ).catch(() => {});
    } catch {}
  };

  // Coupon Actions (Synced with Cloud Firestore)
  const addCoupon = (couponData: Omit<Coupon, 'id' | 'usedCount'>) => {
    const newCoupon: Coupon = {
      ...couponData,
      id: `c_${Date.now()}`,
      code: couponData.code.toUpperCase().trim(),
      usedCount: 0,
    };
    setCoupons((prev) => [newCoupon, ...prev]);
    try {
      setDoc(doc(db, 'coupons', newCoupon.id), cleanForFirestore(newCoupon), { merge: true }).catch(() => {});
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        { deletedCouponIds: arrayRemove(newCoupon.id), updatedAt: new Date().toISOString() },
        { merge: true }
      ).catch(() => {});
    } catch {}
  };

  const updateCoupon = (id: string, updated: Partial<Coupon>) => {
    setCoupons((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const mergedCoupon: Coupon = {
          ...c,
          ...updated,
          code: updated.code ? updated.code.toUpperCase().trim() : c.code,
        };
        try {
          setDoc(doc(db, 'coupons', id), cleanForFirestore(mergedCoupon), { merge: true }).catch(() => {});
        } catch {}
        return mergedCoupon;
      })
    );
  };

  const deleteCoupon = (id: string) => {
    setCoupons((prev) => prev.filter((c) => c.id !== id));
    try {
      deleteDoc(doc(db, 'coupons', id)).catch(() => {});
      setDoc(
        doc(db, 'settings', 'system_deletions'),
        { deletedCouponIds: arrayUnion(id), updatedAt: new Date().toISOString() },
        { merge: true }
      ).catch(() => {});
    } catch {}
  };

  const toggleCouponActive = (id: string) => {
    setCoupons((prev) =>
      prev.map((c) => {
        if (c.id !== id) return c;
        const toggled = { ...c, active: !c.active };
        try {
          setDoc(doc(db, 'coupons', id), cleanForFirestore(toggled), { merge: true }).catch(() => {});
        } catch {}
        return toggled;
      })
    );
  };

  const addAuditLog = (
    action: string,
    entity: AuditLogEntry['entity'],
    entityId: string,
    oldValue?: string,
    newValue?: string
  ) => {
    const newEntry: AuditLogEntry = {
      id: `aud-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      who: currentAdminUser.name,
      role: currentAdminUser.role,
      action,
      entity,
      entityId,
      oldValue,
      newValue,
      timestamp: new Date().toISOString(),
    };
    setAuditLogs((prev) => {
      const updated = [newEntry, ...prev.slice(0, 199)];
      try {
        localStorage.setItem('redmode_audit_logs', JSON.stringify(updated));
      } catch (e) {}
      return updated;
    });

    // Cloud Firestore Sync: Record immutable security audit log
    recordFirestoreAuditLog(action, entity, entityId, {
      adminId: currentAdminUser.id,
      adminName: currentAdminUser.name,
      role: currentAdminUser.role,
      oldValue,
      newValue,
    }).catch((err) => {
      console.debug('Firestore AuditLog recording skipped/offline:', err);
    });
  };

  const persistOrderUpdate = (updatedOrder: Order) => {
    fetch('/api/orders', {
      method: 'POST',
      headers: getAdminSessionToken() ? buildAdminAuthHeaders(true) : getCustomerAuthHeaders(true),
      credentials: 'include',
      body: JSON.stringify(updatedOrder),
    }).catch(() => {});
    try {
      const orderDocId = updatedOrder.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
      setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(updatedOrder), { merge: true }).catch(() => {});
    } catch {}
  };

  const updateOrderStatus = (orderId: string, status: Order['orderStatus']) => {
    let oldStatus = '';
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id === orderId) {
          oldStatus = o.orderStatus;
          const isCancelling =
            (status === 'Cancelled' || (status as any) === 'CANCELLED') &&
            o.orderStatus !== 'Cancelled' &&
            (o.orderStatus as any) !== 'CANCELLED';
          if (isCancelling) {
            restoreOrderInventory(o);
          }
          const updated = {
            ...o,
            orderStatus: status,
            ...(isCancelling ? { inventoryRestored: true } : {}),
          };
          persistOrderUpdate(updated);
          return updated;
        }
        return o;
      })
    );
    addAuditLog(`Order status updated to ${status}`, 'Order', orderId, oldStatus, status);
    logAdminActivity({
      adminId: currentAdminUser.id,
      adminName: currentAdminUser.name,
      role: currentAdminUser.role,
      action: `Updated status of Order #${orderId} to '${status}'`,
      type: 'order_status',
      target: orderId,
    });
  };

  const updateOrderPaymentStatus = (orderId: string, paymentStatus: Order['paymentStatus']) => {
    let oldPaymentStatus = '';
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id === orderId) {
          oldPaymentStatus = o.paymentStatus;
          const updated = { ...o, paymentStatus };
          persistOrderUpdate(updated);
          return updated;
        }
        return o;
      })
    );
    addAuditLog(`Order payment status updated to ${paymentStatus}`, 'Order', orderId, oldPaymentStatus, paymentStatus);
  };

  const updateCodVerificationStatus = (
    orderId: string,
    status: 'UNVERIFIED' | 'CONFIRMED' | 'REJECTED',
    verifiedBy: string = 'Admin WhatsApp Desk'
  ) => {
    let oldStatus = 'UNVERIFIED';
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== orderId) return o;
        oldStatus = o.codVerificationStatus || 'UNVERIFIED';
        const isRejecting =
          status === 'REJECTED' &&
          o.orderStatus !== 'Cancelled' &&
          (o.orderStatus as any) !== 'CANCELLED';
        if (isRejecting) {
          restoreOrderInventory(o);
        }
        const updated: Order = {
          ...o,
          codVerificationStatus: status,
          codVerifiedAt: new Date().toISOString(),
          codVerifiedBy: verifiedBy,
          orderStatus: status === 'CONFIRMED' ? 'Confirmed' : status === 'REJECTED' ? 'CANCELLED' : o.orderStatus,
          ...(isRejecting ? ({ inventoryRestored: true } as any) : {}),
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );
    addAuditLog(`COD Verification set to ${status} by ${verifiedBy}`, 'Order', orderId, oldStatus, status);
  };

  const inFlightDelhiveryOrdersRef = useRef<Set<string>>(new Set());
  const transitioningRtdOrdersRef = useRef<Set<string>>(new Set());

  const getActiveDelhiveryChannel = (): ShippingChannelConfig | undefined => {
    const active = settings.activeShippingChannelId
      ? settings.shippingChannels?.find((c) => c.id === settings.activeShippingChannelId && c.enabled !== false)
      : undefined;
    if (active?.provider === 'delhivery') return active;
    return settings.shippingChannels?.find((c) => c.provider === 'delhivery' && c.enabled !== false);
  };

  /**
   * Automatically creates a real Delhivery CMU shipment and saves the genuine AWB against a Confirmed order.
   * CRITICAL: NEVER moves the order to RTD — order strictly remains Confirmed until the shipping label is actually downloaded.
   */
  const generateDelhiveryAwbForConfirmedOrder = async (
    orderIdOrOrder: string | Order,
    modeOverride?: 'Surface' | 'Express'
  ): Promise<{ success: boolean; awb?: string; alreadyExists?: boolean; message: string }> => {
    const targetOrder =
      typeof orderIdOrOrder === 'string'
        ? orders.find((o) => o.id === orderIdOrOrder)
        : orderIdOrOrder;

    if (!targetOrder) {
      return { success: false, message: 'Order not found.' };
    }

    const rawStatus = String(targetOrder.orderStatus || '').toLowerCase();
    const isOrderConfirmed =
      targetOrder.customerConfirmed === true ||
      targetOrder.codVerificationStatus === 'CONFIRMED' ||
      rawStatus === 'confirmed' ||
      rawStatus === 'rtd' ||
      rawStatus.includes('ready to ship') ||
      rawStatus.includes('ready to dispatch');

    if (!isOrderConfirmed || rawStatus.includes('cancel') || rawStatus.includes('expire')) {
      return {
        success: false,
        message: 'Order must be Confirmed by customer before creating a Delhivery shipment.',
      };
    }

    // 1. Prevent duplicate shipment creation if a real Delhivery AWB already exists
    if (hasRealDelhiveryAwb(targetOrder)) {
      const existingAwb = getOrderAwbNumber(targetOrder);
      return {
        success: true,
        awb: existingAwb,
        alreadyExists: true,
        message: `Real Delhivery AWB #${existingAwb} is already assigned to this order.`,
      };
    }

    const normId = String(targetOrder.id).trim().replace(/^#/, '');
    if (inFlightDelhiveryOrdersRef.current.has(normId)) {
      return {
        success: false,
        message: 'Delhivery AWB generation is already in progress for this order.',
      };
    }

    const delhiveryChannel = getActiveDelhiveryChannel();
    const dCfg = settings.delhiverySettings;
    const mode: 'Surface' | 'Express' =
      modeOverride ||
      (delhiveryChannel?.shippingMode === 'Express' || dCfg?.defaultShippingMode === 'Express'
        ? 'Express'
        : 'Surface');
    const courierTitle = delhiveryChannel?.name || 'Delhivery Direct B2C';
    const warehouseName = delhiveryChannel?.warehouseName || dCfg?.warehouseName || 'REDMODE B2C';
    const pickupPincode = delhiveryChannel?.pickupPincode || dCfg?.pickupPincode || '250002';

    inFlightDelhiveryOrdersRef.current.add(normId);

    // Mark creating state while strictly preserving Confirmed status
    setOrders((prev) =>
      prev.map((o) =>
        o.id === targetOrder.id
          ? {
              ...o,
              delhiveryShipmentStatus: 'creating',
              delhiveryShipmentError: undefined,
            }
          : o
      )
    );

    try {
      const response = await fetch('/api/delhivery/create-shipment', {
        method: 'POST',
        headers: buildAdminAuthHeaders(true),
        credentials: 'include',
        body: JSON.stringify({
          order: targetOrder,
          mode,
          officialWaybill: false,
          apiToken: delhiveryChannel?.apiKey || dCfg?.apiToken || '',
          clientName: delhiveryChannel?.clientId || dCfg?.clientName || 'Redmode',
          warehouseName,
          pickupPincode,
          pickupAddress: delhiveryChannel?.pickupAddress || dCfg?.pickupAddress || '',
          pickupPhone: delhiveryChannel?.pickupPhone || dCfg?.pickupPhone || '7302797464',
          environment: delhiveryChannel?.environment || dCfg?.environment || 'production',
        }),
      });

      const res = await response.json().catch(() => null);
      if (response.ok && res?.success && res.waybill && res.configured !== false) {
        const realWaybill = String(res.waybill).trim();
        const nowIso = new Date().toISOString();
        const trackingUrl = delhiveryChannel?.trackingUrlTemplate
          ? delhiveryChannel.trackingUrlTemplate.replace('{{awb}}', realWaybill)
          : `https://www.delhivery.com/track/package/${realWaybill}`;

        setOrders((prev) =>
          prev.map((o) => {
            if (o.id !== targetOrder.id) return o;
            // CRITICAL: Preserve current orderStatus (remains Confirmed — NEVER auto-transition to RTD here!)
            const synced: Order = {
              ...o,
              awb_number: realWaybill,
              awbSource: 'delhivery_live',
              delhiveryShipmentStatus: 'created',
              delhiveryShipmentError: undefined,
              delhiverySortCode: res.sortCode || o.delhiverySortCode,
              delhiveryCreatedAt: o.delhiveryCreatedAt || nowIso,
              delhiveryRefNum: res.refnum || o.delhiveryRefNum,
              selected_courier_name: courierTitle,
              shipment_status: o.shipment_status === 'RTD' ? 'RTD' : 'Manifested',
              label_url_or_data: `/api/shipping/label/${encodeURIComponent(realWaybill)}`,
              shipmozo: {
                courier: courierTitle,
                awb: realWaybill,
                trackingUrl,
                status: o.shipmozo?.status === 'RTD' ? 'RTD' : 'Manifested',
                labelGenerated: true,
                shippedAt: o.shipmozo?.shippedAt,
                history: [
                  {
                    status: 'Delhivery CMU Manifested',
                    location: `${warehouseName} (${pickupPincode})`,
                    timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                    note: `Real Delhivery Waybill #${realWaybill} generated (${res.environment || 'production'}). Awaiting admin label download before RTD.`,
                  },
                  ...(o.shipmozo?.history || []),
                ],
              },
              activityLog: [
                {
                  id: `act-awb-${Date.now()}`,
                  timestamp: nowIso,
                  title: 'Real Delhivery AWB Generated',
                  description: `Official Waybill #${realWaybill} saved against Confirmed order. Download shipping label to move to RTD.`,
                  source: 'delhivery',
                },
                ...(o.activityLog || []),
              ],
            };
            persistOrderUpdate(synced);
            return synced;
          })
        );

        if (!res.alreadyExists) {
          addAuditLog(
            `Real Delhivery AWB #${realWaybill} generated (order remains Confirmed pending label download)`,
            'Order',
            targetOrder.id
          );
          logAdminActivity({
            adminId: currentAdminUser.id,
            adminName: currentAdminUser.name,
            role: currentAdminUser.role,
            action: `Generated real Delhivery AWB #${realWaybill} for Confirmed Order #${targetOrder.id}`,
            type: 'awb_generation',
            target: targetOrder.id,
          });
        }

        return {
          success: true,
          awb: realWaybill,
          alreadyExists: Boolean(res.alreadyExists),
          message: `Real Delhivery AWB #${realWaybill} generated. Download shipping label to move order to RTD.`,
        };
      }

      const errMsg =
        res?.message ||
        `Delhivery shipment creation failed (HTTP ${response.status}). Order remains Confirmed without AWB.`;

      setOrders((prev) =>
        prev.map((o) => {
          if (o.id !== targetOrder.id) return o;
          const failedOrder: Order = {
            ...o,
            delhiveryShipmentStatus: 'failed',
            delhiveryShipmentError: errMsg,
          };
          persistOrderUpdate(failedOrder);
          return failedOrder;
        })
      );

      return { success: false, message: errMsg };
    } catch (err: any) {
      const errMsg = err?.message || 'Network error while generating Delhivery AWB.';
      setOrders((prev) =>
        prev.map((o) => {
          if (o.id !== targetOrder.id) return o;
          const failedOrder: Order = {
            ...o,
            delhiveryShipmentStatus: 'failed',
            delhiveryShipmentError: errMsg,
          };
          persistOrderUpdate(failedOrder);
          return failedOrder;
        })
      );
      return { success: false, message: errMsg };
    } finally {
      inFlightDelhiveryOrdersRef.current.delete(normId);
    }
  };

  const confirmCustomerOrder = (
    orderId: string,
    method: 'WhatsApp Reply' | 'Phone Call' | 'Admin Desk' = 'WhatsApp Reply'
  ) => {
    const nowIso = new Date().toISOString();
    const existingTarget = orders.find((o) => o.id === orderId);
    let confirmedSnapshot: Order | null = null;

    setOrders((prev) => {
      const target = prev.find((o) => o.id === orderId);
      if (!target) return prev;

      const wasExpired =
        target.isExpired ||
        target.orderStatus === 'Expired' ||
        target.orderStatus === 'Cancelled' ||
        (target.orderStatus as any) === 'CANCELLED';

      const updatedOrder: Order = {
        ...target,
        customerConfirmed: true,
        customerConfirmedAt: nowIso,
        codVerificationStatus: 'CONFIRMED',
        orderStatus: 'Confirmed',
        whatsappStatus: 'Confirmed',
        whatsappReply: method === 'Phone Call' ? 'VERIFIED_ON_CALL' : 'YES',
        whatsappReplyAt: nowIso,
        codVerifiedBy: method,
        isExpired: false,
        expiredAt: undefined,
        confirmationAckSent: true,
        confirmationAckSentAt: nowIso,
        createdAt: wasExpired ? nowIso : target.createdAt,
        reactivatedAt: wasExpired ? nowIso : target.reactivatedAt,
      };
      confirmedSnapshot = updatedOrder;

      // Persist confirmed/reactivated order to Backend & Cloud Firestore (remains Confirmed, NOT RTD)
      persistOrderUpdate(updatedOrder);

      const remaining = prev.filter((o) => o.id !== orderId);
      return [updatedOrder, ...remaining];
    });

    addAuditLog(
      method === 'Phone Call'
        ? `Order confirmed via Phone Call by admin. Moved to Confirmed queue & queued real Delhivery AWB creation.`
        : `Customer order confirmed via ${method}. Order moved to Confirmed & queued real Delhivery AWB creation.`,
      'Order',
      orderId,
      'Pending',
      'Confirmed'
    );

    // Automatically create real Delhivery shipment & obtain AWB while strictly keeping order in Confirmed
    const orderForShipment =
      confirmedSnapshot ||
      (existingTarget
        ? {
            ...existingTarget,
            customerConfirmed: true,
            customerConfirmedAt: nowIso,
            codVerificationStatus: 'CONFIRMED' as const,
            orderStatus: 'Confirmed' as OrderStatus,
          }
        : null);

    if (orderForShipment && !hasRealDelhiveryAwb(orderForShipment)) {
      void generateDelhiveryAwbForConfirmedOrder(orderForShipment);
    }
  };

  const getAdminAuthHeaders = (): Record<string, string> => {
    return buildAdminAuthHeaders(false);
  };

  const refreshOrdersFromServer = async (): Promise<void> => {
    if (syncServerOrdersFnRef.current) {
      await syncServerOrdersFnRef.current();
    }
  };

  /**
   * HYBRID MANUAL CONFIRMATION (100% independent of Meta WhatsApp API)
   * Executes the backend atomic confirmOrderAtomically() endpoint so manual confirmation
   * and WhatsApp YES share one atomic guard & never create duplicate Delhivery AWBs.
   */
  const confirmOrderManually = async (
    orderId: string,
    note?: string,
    confirmationSource: Order['confirmationSource'] = 'Phone Call'
  ): Promise<{ success: boolean; alreadyConfirmed?: boolean; order?: Order; awb?: string; message: string }> => {
    const target = orders.find((o) => o.id === orderId);
    try {
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/confirm-manual`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({
          adminConfirmedCustomerContact: true,
          confirmationSource: confirmationSource || 'Phone Call',
          note: note?.trim() || '',
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        const updatedOrder: Order | undefined = data.order;
        if (updatedOrder) {
          setOrders((prev) => {
            const exists = prev.some((o) => o.id === updatedOrder.id);
            if (!exists) return [updatedOrder, ...prev];
            return prev.map((o) => (o.id === updatedOrder.id ? { ...o, ...updatedOrder } : o));
          });
          const orderDocId = updatedOrder.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
          setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(updatedOrder), { merge: true }).catch(() => {});
        }
        addAuditLog(
          data.alreadyConfirmed
            ? `Manual confirmation skipped — order already confirmed.`
            : `Order manually confirmed via ${confirmationSource || 'Phone Call'}${note ? ` (${note.trim()})` : ''}. Moved to Confirmed${
                data.awb ? ` with real Delhivery AWB #${data.awb}` : ''
              }.`,
          'Order',
          orderId,
          target?.orderStatus || 'NEW',
          'Confirmed'
        );
        return {
          success: true,
          alreadyConfirmed: Boolean(data.alreadyConfirmed),
          order: updatedOrder,
          awb: data.awb || updatedOrder?.awb_number,
          message:
            data.message ||
            (data.alreadyConfirmed
              ? `Order ${orderId} was already confirmed.`
              : `Order ${orderId} manually confirmed.`),
        };
      }
      return {
        success: false,
        message: data?.message || `Unable to confirm order ${orderId} (HTTP ${res.status}).`,
      };
    } catch {
      if (!target) {
        return { success: false, message: `Order ${orderId} not found.` };
      }
      if (target.customerConfirmed || String(target.orderStatus || '').toLowerCase() === 'confirmed') {
        return {
          success: true,
          alreadyConfirmed: true,
          order: target,
          awb: getOrderAwbNumber(target) || undefined,
          message: `Order ${orderId} is already confirmed.`,
        };
      }
      const nowIso = new Date().toISOString();
      const updatedOrder: Order = {
        ...target,
        orderStatus: 'Confirmed',
        customerConfirmed: true,
        customerConfirmedAt: nowIso,
        confirmationMethod: 'Manual',
        confirmationSource: confirmationSource || 'Phone Call',
        confirmedByAdminId: currentAdminUser?.id || 'admin',
        confirmedByAdminName: currentAdminUser?.name || 'Admin',
        codVerificationStatus: 'CONFIRMED',
        codVerifiedBy: `${confirmationSource || 'Phone Call'} (${currentAdminUser?.name || 'Admin'})`,
        needsManualFollowUp: false,
        isExpired: false,
        updatedAt: nowIso,
        syncVersion: (target.syncVersion || 1) + 1,
        internalNotes: note?.trim()
          ? `${target.internalNotes ? `${target.internalNotes}\n` : ''}[Manual Confirm] ${note.trim()}`
          : target.internalNotes,
      };
      setOrders((prev) => prev.map((o) => (o.id === orderId ? updatedOrder : o)));
      persistOrderUpdate(updatedOrder);
      addAuditLog(
        `Order manually confirmed (${confirmationSource || 'Phone Call'}) by ${currentAdminUser?.name || 'Admin'}. Moved to Confirmed.`,
        'Order',
        orderId,
        target.orderStatus,
        'Confirmed'
      );
      let awb: string | undefined;
      if (!hasRealDelhiveryAwb(updatedOrder)) {
        const shipRes = await generateDelhiveryAwbForConfirmedOrder(updatedOrder);
        awb = shipRes.awb;
      }
      return {
        success: true,
        order: updatedOrder,
        awb,
        message: awb
          ? `Order ${orderId} manually confirmed with Delhivery AWB #${awb}. Generate label to move to RTD.`
          : `Order ${orderId} manually confirmed.`,
      };
    }
  };

  /**
   * ATOMIC BULK CONFIRMATION (Upcoming -> Confirmed, works 100% independently of Meta API)
   */
  const confirmOrdersBulk = async (
    orderIds: string[],
    note?: string,
    confirmationSource: Order['confirmationSource'] = 'Phone Call'
  ) => {
    const cleanIds = Array.from(new Set(orderIds.filter(Boolean)));
    if (cleanIds.length === 0) {
      return {
        success: false,
        confirmedCount: 0,
        alreadyConfirmedCount: 0,
        awbGeneratedCount: 0,
        failedCount: 0,
        message: 'Select at least one order to confirm.',
      };
    }
    try {
      const res = await fetch('/api/admin/orders/confirm-bulk', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({
          orderIds: cleanIds,
          confirmationSource: confirmationSource || 'Phone Call',
          note: note?.trim() || 'Bulk confirmed by Admin',
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        const returnedOrders: Order[] = Array.isArray(data.orders) ? data.orders : [];
        if (returnedOrders.length > 0) {
          const mapById = new Map(returnedOrders.map((o) => [o.id, o]));
          setOrders((prev) => prev.map((o) => (mapById.has(o.id) ? { ...o, ...mapById.get(o.id)! } : o)));
          returnedOrders.forEach((ord) => {
            const docId = ord.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
            setDoc(doc(db, 'orders', docId), cleanForFirestore(ord), { merge: true }).catch(() => {});
          });
        }
        return {
          success: Boolean(data.success),
          confirmedCount: Number(data.confirmedCount || 0),
          alreadyConfirmedCount: Number(data.alreadyConfirmedCount || 0),
          awbGeneratedCount: Number(data.awbGeneratedCount || 0),
          failedCount: Number(data.failedCount || 0),
          message: data.message || `Confirmed ${data.confirmedCount || 0} order(s).`,
        };
      }
      return {
        success: false,
        confirmedCount: 0,
        alreadyConfirmedCount: 0,
        awbGeneratedCount: 0,
        failedCount: cleanIds.length,
        message: data?.message || `Bulk confirm failed (HTTP ${res.status}).`,
      };
    } catch {
      let confirmedCount = 0;
      let failedCount = 0;
      for (const oid of cleanIds) {
        const r = await confirmOrderManually(oid, note, confirmationSource);
        if (r.success && !r.alreadyConfirmed) confirmedCount++;
        else if (!r.success) failedCount++;
      }
      return {
        success: confirmedCount > 0,
        confirmedCount,
        alreadyConfirmedCount: 0,
        awbGeneratedCount: 0,
        failedCount,
        message: `Confirmed ${confirmedCount} order(s)${failedCount > 0 ? `, ${failedCount} failed` : ''}.`,
      };
    }
  };

  /**
   * ATOMIC SINGLE & BULK SHIPPING LABEL GENERATION -> AUTO-MOVE TO RTD
   */
  const generateShippingLabelAndMoveToRtd = async (orderId: string) => {
    try {
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/generate-label`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        const updated: Order | undefined = data.order;
        if (updated) {
          setOrders((prev) => prev.map((o) => (o.id === updated.id ? { ...o, ...updated } : o)));
          const docId = updated.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
          setDoc(doc(db, 'orders', docId), cleanForFirestore(updated), { merge: true }).catch(() => {});
        }
        return {
          success: true,
          alreadyLabeled: Boolean(data.alreadyLabeled),
          order: updated,
          awb: data.awb || updated?.awb_number,
          message: data.message || `Label generated for ${orderId} and moved to RTD.`,
        };
      }
      if (data?.order) {
        setOrders((prev) => prev.map((o) => (o.id === data.order.id ? { ...o, ...data.order } : o)));
      }
      return {
        success: false,
        order: data?.order,
        message: data?.message || `Failed to generate label for ${orderId}. Order remains in Confirmed.`,
      };
    } catch (err: any) {
      return {
        success: false,
        message: err?.message || 'Unable to connect to label generator service.',
      };
    }
  };

  const generateShippingLabelsBulk = async (orderIds: string[]) => {
    const cleanIds = Array.from(new Set(orderIds.filter(Boolean)));
    if (cleanIds.length === 0) {
      return {
        success: false,
        generatedCount: 0,
        alreadyLabeledCount: 0,
        failedCount: 0,
        message: 'Select at least one Confirmed order to generate shipping labels.',
      };
    }
    try {
      const res = await fetch('/api/admin/orders/labels/generate-bulk', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ orderIds: cleanIds }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        const returnedOrders: Order[] = Array.isArray(data.orders) ? data.orders : [];
        if (returnedOrders.length > 0) {
          const mapById = new Map(returnedOrders.map((o) => [o.id, o]));
          setOrders((prev) => prev.map((o) => (mapById.has(o.id) ? { ...o, ...mapById.get(o.id)! } : o)));
          returnedOrders.forEach((ord) => {
            const docId = ord.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
            setDoc(doc(db, 'orders', docId), cleanForFirestore(ord), { merge: true }).catch(() => {});
          });
        }
        return {
          success: Boolean(data.success),
          generatedCount: Number(data.generatedCount || 0),
          alreadyLabeledCount: Number(data.alreadyLabeledCount || 0),
          failedCount: Number(data.failedCount || 0),
          results: data.results,
          message: data.message || `Generated ${data.generatedCount || 0} label(s).`,
        };
      }
      return {
        success: false,
        generatedCount: 0,
        alreadyLabeledCount: 0,
        failedCount: cleanIds.length,
        message: data?.message || `Bulk label generation failed (HTTP ${res.status}).`,
      };
    } catch (err: any) {
      return {
        success: false,
        generatedCount: 0,
        alreadyLabeledCount: 0,
        failedCount: cleanIds.length,
        message: err?.message || 'Bulk label generation network error.',
      };
    }
  };

  const downloadBatchShippingLabels = async (orderIds: string[]) => {
    const cleanIds = Array.from(new Set(orderIds.filter(Boolean)));
    if (cleanIds.length === 0) {
      return { success: false, message: 'No labeled orders selected for download.' };
    }
    try {
      const res = await fetch('/api/admin/orders/labels/download-batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ orderIds: cleanIds }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        return { success: false, message: errData?.message || 'Unable to download batch labels.' };
      }
      const blob = await res.blob();
      const count = Number(res.headers.get('X-Batch-Label-Count') || cleanIds.length);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `RedMode-Shipping-Labels-${count}.html`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      return {
        success: true,
        count,
        message: `Downloaded ${count} shipping label(s) in one print-ready batch file.`,
      };
    } catch (err: any) {
      return { success: false, message: err?.message || 'Batch label download failed.' };
    }
  };

  const updateOrderRtdStatus = async (
    orderId: string,
    updates: {
      packingStatus?: 'Unpacked' | 'Packed';
      dispatchStatus?: 'Awaiting Pickup Scan' | 'Pickup Scheduled' | 'Handed Over';
    }
  ) => {
    try {
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/rtd-status`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify(updates),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.order) {
        const updated: Order = data.order;
        setOrders((prev) => prev.map((o) => (o.id === updated.id ? { ...o, ...updated } : o)));
        const docId = updated.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
        setDoc(doc(db, 'orders', docId), cleanForFirestore(updated), { merge: true }).catch(() => {});
        return { success: true, order: updated, message: data.message || 'RTD status updated.' };
      }
      return { success: false, message: data?.message || 'Failed to update RTD status.' };
    } catch (err: any) {
      return { success: false, message: err?.message || 'Network error updating RTD status.' };
    }
  };

  const runOrderLifecycleSync = async () => {
    try {
      const res = await fetch('/api/admin/whatsapp/scheduler/run', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => null);
      await refreshOrdersFromServer();
      if (res.ok && data?.success) {
        const r = data.result || {};
        return {
          success: true,
          prepaidAutoConfirmed: Number(r.prepaidAutoConfirmed || 0),
          codAutoCancelled48h: Number(r.codAutoCancelled48h || 0),
          message: `Auto-Sync complete: ${r.prepaidAutoConfirmed || 0} Prepaid confirmed (8 AM IST), ${r.codAutoCancelled48h || 0} COD expired (48h).`,
        };
      }
      return { success: false, message: data?.message || 'Auto-Sync could not complete.' };
    } catch (err: any) {
      return { success: false, message: err?.message || 'Auto-Sync network error.' };
    }
  };

  const runCourierTrackingSync = async () => {
    try {
      const res = await fetch('/api/admin/orders/sync-tracking', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        if (Array.isArray(data.orders) && data.orders.length > 0) {
          await refreshOrdersFromServer();
        }
        const r = data.result || {};
        return {
          success: true,
          checked: Number(r.checked || 0),
          movedToInTransit: Number(r.movedToInTransit || 0),
          movedToCompleted: Number(r.movedToCompleted || 0),
          message: r.skipped
            ? 'Delhivery API token not configured yet — configure in Logistics settings to enable live scan sync.'
            : `Synced ${r.checked || 0} AWB(s): ${r.movedToInTransit || 0} moved to In Transit, ${r.movedToCompleted || 0} delivered (Completed).`,
        };
      }
      return { success: false, message: data?.message || 'Courier tracking sync failed.' };
    } catch (err: any) {
      return { success: false, message: err?.message || 'Courier tracking sync error.' };
    }
  };

  /**
   * HYBRID ATOMIC CANCELLATION (Shared atomic guard + once-only stock restoration + structured reason category)
   */
  const cancelOrderAtomically = async (
    orderId: string,
    reason = 'Admin cancelled order',
    cancellationCategory: Order['cancellationCategory'] = 'admin_cancelled'
  ): Promise<{ success: boolean; alreadyCancelled?: boolean; order?: Order; message: string }> => {
    const target = orders.find((o) => o.id === orderId);
    try {
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/cancel`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ reason, cancellationCategory }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        const updatedOrder: Order | undefined = data.order;
        if (updatedOrder) {
          const shouldRestoreFsStock =
            updatedOrder.inventoryRestored === true &&
            !updatedOrder.firestoreInventoryRestored &&
            !target?.firestoreInventoryRestored;
          if (shouldRestoreFsStock) {
            restoreOrderInventory({ ...updatedOrder, inventoryRestored: false });
          }
          const syncedOrder: Order = shouldRestoreFsStock
            ? { ...updatedOrder, firestoreInventoryRestored: true }
            : updatedOrder;
          setOrders((prev) => prev.map((o) => (o.id === syncedOrder.id ? { ...o, ...syncedOrder } : o)));
          const orderDocId = syncedOrder.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
          setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(syncedOrder), { merge: true }).catch(() => {});
          if (shouldRestoreFsStock) {
            fetch('/api/orders', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(syncedOrder),
            }).catch(() => {});
          }
        }
        addAuditLog(
          data.alreadyCancelled
            ? `Cancel skipped — order already cancelled.`
            : `Order cancelled by admin (${reason}). Stock restored atomically once.`,
          'Order',
          orderId,
          target?.orderStatus || 'NEW',
          'Cancelled'
        );
        return {
          success: true,
          alreadyCancelled: Boolean(data.alreadyCancelled),
          order: updatedOrder,
          message: data.message || `Order ${orderId} cancelled.`,
        };
      }
      return {
        success: false,
        message: data?.message || `Unable to cancel order ${orderId} (HTTP ${res.status}).`,
      };
    } catch {
      if (!target) return { success: false, message: `Order ${orderId} not found.` };
      if (target.orderStatus === 'Cancelled') {
        return { success: true, alreadyCancelled: true, order: target, message: `Order ${orderId} is already cancelled.` };
      }
      const nowIso = new Date().toISOString();
      if (!target.inventoryRestored) {
        restoreOrderInventory(target);
      }
      const updatedOrder: Order = {
        ...target,
        orderStatus: 'Cancelled',
        customerConfirmed: false,
        needsManualFollowUp: false,
        cancelledAt: nowIso,
        cancelledByAdminId: currentAdminUser?.id || 'admin',
        cancelledByAdminName: currentAdminUser?.name || 'Admin',
        cancellationSource: 'admin',
        cancellationReason: reason,
        inventoryRestored: true,
        firestoreInventoryRestored: true,
        updatedAt: nowIso,
        syncVersion: (target.syncVersion || 1) + 1,
      };
      setOrders((prev) => prev.map((o) => (o.id === orderId ? updatedOrder : o)));
      persistOrderUpdate(updatedOrder);
      addAuditLog(`Order cancelled by admin (${reason}).`, 'Order', orderId, target.orderStatus, 'Cancelled');
      return { success: true, order: updatedOrder, message: `Order ${orderId} cancelled and stock restored.` };
    }
  };

  /**
   * RETRY WHATSAPP CONFIRMATION (Safe resend for Upcoming orders)
   */
  const retryOrderWhatsApp = async (
    orderId: string
  ): Promise<{ success: boolean; order?: Order; message: string }> => {
    try {
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/retry-whatsapp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => null);
      if (data?.order) {
        const updatedOrder: Order = data.order;
        setOrders((prev) => prev.map((o) => (o.id === updatedOrder.id ? { ...o, ...updatedOrder } : o)));
        const orderDocId = updatedOrder.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
        setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(updatedOrder), { merge: true }).catch(() => {});
      }
      return {
        success: Boolean(res.ok && data?.success),
        order: data?.order,
        message:
          data?.message ||
          (res.ok && data?.success
            ? `WhatsApp confirmation resent for ${orderId}.`
            : `WhatsApp retry failed for ${orderId}. You can confirm manually instead.`),
      };
    } catch (err: any) {
      return {
        success: false,
        message: `Network error retrying WhatsApp (${err?.message || 'offline'}). Use Confirm Manually instead.`,
      };
    }
  };

  /**
   * MARK / UNMARK ORDER FOR MANUAL FOLLOW-UP
   */
  const markOrderForFollowUp = async (
    orderId: string,
    flagged: boolean,
    reason?: string
  ): Promise<{ success: boolean; order?: Order; message: string }> => {
    try {
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/mark-followup`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...getAdminAuthHeaders(),
        },
        credentials: 'include',
        body: JSON.stringify({ flagged, reason: reason || '' }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.order) {
        const updatedOrder: Order = data.order;
        setOrders((prev) => prev.map((o) => (o.id === updatedOrder.id ? { ...o, ...updatedOrder } : o)));
        const orderDocId = updatedOrder.id.replace(/[^a-zA-Z0-9_-]/g, '') || `ord_${Date.now()}`;
        setDoc(doc(db, 'orders', orderDocId), cleanForFirestore(updatedOrder), { merge: true }).catch(() => {});
        return {
          success: true,
          order: updatedOrder,
          message:
            data.message ||
            (flagged ? `Order ${orderId} marked for manual follow-up.` : `Follow-up cleared for ${orderId}.`),
        };
      }
      return {
        success: false,
        message: data?.message || `Unable to update follow-up status for ${orderId}.`,
      };
    } catch {
      const target = orders.find((o) => o.id === orderId);
      if (!target) return { success: false, message: `Order ${orderId} not found.` };
      const nowIso = new Date().toISOString();
      const updatedOrder: Order = {
        ...target,
        needsManualFollowUp: flagged,
        manualFollowUpFlaggedAt: flagged ? nowIso : undefined,
        manualFollowUpReason: flagged ? reason || 'Marked for manual follow-up by admin' : undefined,
        updatedAt: nowIso,
        syncVersion: (target.syncVersion || 1) + 1,
      };
      setOrders((prev) => prev.map((o) => (o.id === orderId ? updatedOrder : o)));
      persistOrderUpdate(updatedOrder);
      return {
        success: true,
        order: updatedOrder,
        message: flagged ? `Order ${orderId} marked for manual follow-up.` : `Follow-up cleared for ${orderId}.`,
      };
    }
  };

  // Helper to generate official format AWB for non-Delhivery carriers only
  const generateAwbForChannel = (channel?: ShippingChannelConfig): string => {
    if (!channel) {
      return `606696${Math.floor(10000000 + Math.random() * 90000000)}`;
    }
    switch (channel.provider) {
      case 'amazon':
        return `ATS${Math.floor(1000000000 + Math.random() * 9000000000)}IN`;
      case 'shiprocket':
        return `SR${Math.floor(100000000 + Math.random() * 900000000)}`;
      case 'bluedart':
        return `BD${Math.floor(100000000 + Math.random() * 900000000)}`;
      case 'dtdc':
        return `DT${Math.floor(100000000 + Math.random() * 900000000)}`;
      case 'xpressbees':
        return `XB${Math.floor(100000000 + Math.random() * 900000000)}`;
      case 'shadowfax':
        return `SF${Math.floor(100000000 + Math.random() * 900000000)}`;
      case 'custom': {
        const clean = channel.name.replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'CUS';
        return `${clean}${Math.floor(100000000 + Math.random() * 900000000)}`;
      }
      case 'delhivery':
      default:
        return `606696${Math.floor(10000000 + Math.random() * 90000000)}`;
    }
  };

  const manifestOrderOnDelhivery = (
    targetOrder: Order,
    _activeChannel?: ShippingChannelConfig,
    mode: 'Surface' | 'Express' = 'Surface'
  ) => {
    void generateDelhiveryAwbForConfirmedOrder(targetOrder, mode);
  };

  /**
   * Safeguarded legacy bulk RTD helper:
   * Enforces strict workflow — Confirmed orders CANNOT enter RTD unless a real Delhivery AWB exists
   * AND the shipping label has actually been downloaded.
   */
  const bulkAcceptOrdersToRTD = (orderIds: string[]): { successCount: number } => {
    if (!orderIds || !orderIds.length) return { successCount: 0 };
    let count = 0;
    orderIds.forEach((oid) => {
      const target = orders.find((o) => o.id === oid);
      if (target && target.labelDownloaded && hasRealDelhiveryAwb(target)) {
        const res = markLabelDownloaded(oid);
        if (res.transitionedToRtd) count++;
      }
    });
    return { successCount: count };
  };

  const bulkCancelOrders = (orderIds: string[], reason = 'Customer did not confirm / Expired'): { successCount: number } => {
    if (!orderIds || !orderIds.length) return { successCount: 0 };
    const nowIso = new Date().toISOString();
    let count = 0;

    setOrders((prev) =>
      prev.map((order) => {
        if (!orderIds.includes(order.id)) return order;
        count++;
        if (order.orderStatus !== 'Cancelled' && (order.orderStatus as any) !== 'CANCELLED') {
          restoreOrderInventory(order);
        }
        const updated = {
          ...order,
          orderStatus: 'Cancelled' as OrderStatus,
          isExpired: true,
          expiredAt: nowIso,
          inventoryRestored: true,
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );

    addAuditLog(`Bulk cancelled ${count} orders: ${reason}`, 'Order', orderIds.join(', '));
    return { successCount: count };
  };

  const send23hReminder = (orderId: string) => {
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== orderId) return o;
        const updated: Order = {
          ...o,
          reminder23hSent: true,
          reminder23hSentAt: new Date().toISOString(),
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );
    addAuditLog(`23-Hour Gentle Reminder sent to customer via WhatsApp`, 'Order', orderId);
  };

  const triggerNightConfirmationNow = (orderId: string) => {
    fetch(`/api/admin/whatsapp/send-confirmation/${encodeURIComponent(orderId)}`, {
      method: 'POST',
      headers: buildAdminAuthHeaders(true),
      credentials: 'include',
    })
      .then((r) => r.json())
      .then((data) => {
        if (data?.order) {
          const updated: Order = data.order;
          setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, ...updated } : o)));
          persistOrderUpdate(updated);
        }
      })
      .catch(() => {});
    addAuditLog(`Scheduled 10:00 AM Confirmation WhatsApp triggered manually for order`, 'Order', orderId);
  };

  const markLabelDownloaded = (orderId: string): { transitionedToRtd: boolean; reason?: string } => {
    const target = orders.find((o) => o.id === orderId);
    if (!target) return { transitionedToRtd: false, reason: 'Order not found.' };
    if (!hasRealDelhiveryAwb(target)) {
      return { transitionedToRtd: false, reason: 'Real Delhivery AWB is required before transitioning to RTD.' };
    }

    const rawStatus = String(target.orderStatus || '').toLowerCase();
    const isAlreadyRtdOrBeyond =
      rawStatus === 'rtd' ||
      rawStatus.includes('ready to ship') ||
      rawStatus.includes('ready to dispatch') ||
      rawStatus === 'booked' ||
      rawStatus.includes('transit') ||
      rawStatus.includes('shipped') ||
      rawStatus.includes('out for delivery') ||
      rawStatus.includes('picked up') ||
      rawStatus.includes('deliver') ||
      rawStatus === 'completed';

    const isCancelled = rawStatus.includes('cancel') || rawStatus.includes('expire') || target.isExpired === true;
    const isConfirmed =
      target.customerConfirmed === true ||
      target.codVerificationStatus === 'CONFIRMED' ||
      rawStatus === 'confirmed';

    if (isCancelled || (!isConfirmed && !isAlreadyRtdOrBeyond)) {
      return { transitionedToRtd: false, reason: 'Only Confirmed orders can transition to RTD upon label download.' };
    }

    // Prevent duplicate status transitions if already in RTD or later stage
    if (isAlreadyRtdOrBeyond) {
      if (!target.labelDownloaded) {
        const nowIso = new Date().toISOString();
        setOrders((prev) =>
          prev.map((o) => {
            if (o.id !== orderId) return o;
            const updated: Order = {
              ...o,
              labelDownloaded: true,
              labelDownloadedAt: o.labelDownloadedAt || nowIso,
            };
            persistOrderUpdate(updated);
            return updated;
          })
        );
      }
      return { transitionedToRtd: false, reason: 'Order is already in RTD or a later dispatch stage.' };
    }

    const normId = String(orderId).trim().replace(/^#/, '');
    if (transitioningRtdOrdersRef.current.has(normId)) {
      return { transitionedToRtd: false, reason: 'Status transition already in progress.' };
    }

    transitioningRtdOrdersRef.current.add(normId);
    const nowIso = new Date().toISOString();
    const awbNumber = getOrderAwbNumber(target);

    try {
      setOrders((prev) =>
        prev.map((o) => {
          if (o.id !== orderId) return o;
          const currentRaw = String(o.orderStatus || '').toLowerCase();
          if (
            currentRaw === 'rtd' ||
            currentRaw.includes('ready to ship') ||
            currentRaw.includes('ready to dispatch') ||
            currentRaw.includes('transit') ||
            currentRaw.includes('shipped') ||
            currentRaw.includes('deliver') ||
            currentRaw === 'completed'
          ) {
            return o;
          }
          const updated: Order = {
            ...o,
            labelDownloaded: true,
            labelDownloadedAt: nowIso,
            acceptedAt: o.acceptedAt || nowIso,
            rtdAt: nowIso,
            orderStatus: 'RTD',
            shipment_status: 'RTD',
            shipmozo: o.shipmozo
              ? {
                  ...o.shipmozo,
                  status: 'RTD',
                  labelGenerated: true,
                  shippedAt: o.shipmozo.shippedAt || nowIso,
                  history: [
                    {
                      status: 'RTD (Ready to Dispatch)',
                      location: settings.delhiverySettings?.warehouseName || 'REDMODE B2C',
                      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                      note: `Shipping label downloaded for AWB #${awbNumber}. Order automatically moved from Confirmed to RTD.`,
                    },
                    ...(o.shipmozo.history || []),
                  ],
                }
              : undefined,
            activityLog: [
              {
                id: `act-rtd-${Date.now()}`,
                timestamp: nowIso,
                title: 'Shipping Label Downloaded → RTD',
                description: `Admin downloaded Delhivery shipping label (AWB #${awbNumber}). Order moved from Confirmed to RTD.`,
                source: 'admin',
              },
              ...(o.activityLog || []),
            ],
          };
          persistOrderUpdate(updated);
          return updated;
        })
      );

      addAuditLog(
        `Shipping label downloaded (AWB #${awbNumber}) — Order automatically moved from Confirmed to RTD`,
        'Order',
        orderId,
        'Confirmed',
        'RTD'
      );
      return { transitionedToRtd: true };
    } finally {
      setTimeout(() => {
        transitioningRtdOrdersRef.current.delete(normId);
      }, 1000);
    }
  };

  /**
   * Downloads the actual scannable Delhivery shipping label (official PDF or Code-128 4x6 thermal file).
   * CRITICAL: Transitions Confirmed -> RTD ONLY AFTER the download succeeds with valid file bytes.
   * If download fails, order strictly remains Confirmed.
   */
  const downloadShippingLabelForOrder = async (
    orderId: string
  ): Promise<{ success: boolean; transitionedToRtd: boolean; awb?: string; format?: string; message: string }> => {
    const order = orders.find((o) => o.id === orderId);
    if (!order) {
      return { success: false, transitionedToRtd: false, message: 'Order not found.' };
    }

    const rawStatus = String(order.orderStatus || '').toLowerCase();
    const isCancelled = rawStatus.includes('cancel') || rawStatus.includes('expire') || order.isExpired === true;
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

    if (!isConfirmedOrLater || isCancelled) {
      return {
        success: false,
        transitionedToRtd: false,
        message: 'Shipping labels can only be downloaded after customer confirmation.',
      };
    }

    if (!hasRealDelhiveryAwb(order)) {
      return {
        success: false,
        transitionedToRtd: false,
        message: 'A real Delhivery AWB has not been generated for this order yet. Generate the Delhivery AWB first.',
      };
    }

    const awb = getOrderAwbNumber(order);
    const delhiveryChannel = getActiveDelhiveryChannel();
    const dCfg = settings.delhiverySettings;

    try {
      const res = await fetch('/api/delhivery/download-label', {
        method: 'POST',
        headers: buildAdminAuthHeaders(true),
        credentials: 'include',
        body: JSON.stringify({
          order,
          awb,
          apiToken: delhiveryChannel?.apiKey || dCfg?.apiToken || '',
          clientName: delhiveryChannel?.clientId || dCfg?.clientName || 'Redmode',
          warehouseName: delhiveryChannel?.warehouseName || dCfg?.warehouseName || 'REDMODE B2C',
          pickupPincode: delhiveryChannel?.pickupPincode || dCfg?.pickupPincode || '250002',
          pickupAddress: delhiveryChannel?.pickupAddress || dCfg?.pickupAddress || '',
          pickupPhone: delhiveryChannel?.pickupPhone || dCfg?.pickupPhone || '7302797464',
          environment: delhiveryChannel?.environment || dCfg?.environment || 'production',
          shippingMode: delhiveryChannel?.shippingMode || dCfg?.defaultShippingMode || 'Surface',
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        return {
          success: false,
          transitionedToRtd: false,
          awb,
          message:
            errJson?.message ||
            `Failed to generate/download shipping label (HTTP ${res.status}). Order remains in current status.`,
        };
      }

      const blob = await res.blob();
      if (!blob || blob.size < 200) {
        return {
          success: false,
          transitionedToRtd: false,
          awb,
          message: 'Downloaded label file was empty or invalid. Order status was not changed.',
        };
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const format = res.headers.get('x-label-format') || (contentType.includes('pdf') ? 'delhivery_official_pdf' : 'delhivery_thermal_code128');
      const ext = contentType.includes('pdf') ? 'pdf' : 'html';
      const safeOrderSlug = order.id.replace(/[^a-zA-Z0-9]/g, '').slice(-8).toUpperCase();
      const safeAwbSlug = awb.replace(/[^a-zA-Z0-9_-]/g, '');
      const fileName = `Delhivery-Label-${safeOrderSlug}-${safeAwbSlug}.${ext}`;

      // Trigger real browser file download
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(objectUrl), 1500);

      // ONLY AFTER successful download action: transition Confirmed -> RTD (idempotent, never duplicates)
      const transition = markLabelDownloaded(order.id);

      logAdminActivity({
        adminId: currentAdminUser.id,
        adminName: currentAdminUser.name,
        role: currentAdminUser.role,
        action: transition.transitionedToRtd
          ? `Downloaded Delhivery Label (AWB #${awb}) & moved Order #${order.id} to RTD`
          : `Re-downloaded Delhivery Label (AWB #${awb}) for Order #${order.id}`,
        type: 'label_print',
        target: order.id,
      });

      return {
        success: true,
        transitionedToRtd: transition.transitionedToRtd,
        awb,
        format,
        message: transition.transitionedToRtd
          ? `Shipping label downloaded (AWB #${awb}). Order #${order.id} automatically moved to RTD!`
          : `Shipping label downloaded (AWB #${awb}).`,
      };
    } catch (err: any) {
      return {
        success: false,
        transitionedToRtd: false,
        awb,
        message: `Label download failed: ${err?.message || 'Network error'}. Order remains Confirmed.`,
      };
    }
  };

  const sendCustomerTrackingUpdate = (orderId: string) => {
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== orderId) return o;
        const updated: Order = {
          ...o,
          trackingSentToCustomer: true,
          trackingSentAt: new Date().toISOString(),
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );
    addAuditLog(`Tracking details sent to customer`, 'Order', orderId);
  };

  const sendDeliveredReviewRequest = (orderId: string) => {
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== orderId) return o;
        const updated: Order = {
          ...o,
          reviewRequestSent: true,
          reviewRequestSentAt: new Date().toISOString(),
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );
    addAuditLog(`Delivered & review request message sent to customer`, 'Order', orderId);
  };

  const updateOrderInternalNotes = (orderId: string, notes: string) => {
    const nowIso = new Date().toISOString();
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== orderId) return o;
        const updated: Order = {
          ...o,
          internalNotes: notes,
          internalNotesUpdatedAt: nowIso,
          internalNotesUpdatedBy: currentAdminUser.name,
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );
    addAuditLog(`Updated internal note for order ${orderId}`, 'Order', orderId);
  };

  const updateProductStock = (productId: string, sizeOrKey: string, newCount: number) => {
    let updatedTotal = 0;
    let updatedStockBySize: Record<string, number> = {};
    setProducts((prev) =>
      prev.map((p) => {
        if (p.id !== productId) return p;
        const currentStockBySize = { ...(p.stockBySize || {}) };
        currentStockBySize[sizeOrKey] = Math.max(0, newCount);
        const total = Object.values(currentStockBySize).reduce<number>((sum, v) => sum + (Number(v) || 0), 0);
        updatedTotal = total;
        updatedStockBySize = currentStockBySize;
        return {
          ...p,
          stockBySize: currentStockBySize,
          stock: total,
        };
      })
    );
    try {
      setDoc(
        doc(db, 'products', productId),
        {
          stockBySize: updatedStockBySize,
          stock: updatedTotal,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      ).catch(() => {});
    } catch {}
  };

  const adjustProductStockWithReason = (
    productId: string,
    sizeOrKey: string,
    adjustment: number,
    reason: string
  ) => {
    const product = products.find((p) => p.id === productId);
    if (!product) return;

    const currentStockBySize = { ...(product.stockBySize || {}) };
    const prevStock = typeof currentStockBySize[sizeOrKey] === 'number' ? currentStockBySize[sizeOrKey] : 0;
    const nextStock = Math.max(0, prevStock + adjustment);
    currentStockBySize[sizeOrKey] = nextStock;
    const total = Object.values(currentStockBySize).reduce<number>((sum, v) => sum + (Number(v) || 0), 0);

    setProducts((prev) => {
      const updated = prev.map((p) => (p.id === productId ? { ...p, stockBySize: currentStockBySize, stock: total } : p));
      idbSet('redmode_products_v2', updated).catch(() => {});
      try {
        localStorage.setItem('redmode_products', JSON.stringify(updated));
      } catch (e) {}
      return updated;
    });

    try {
      setDoc(
        doc(db, 'products', productId),
        {
          stockBySize: currentStockBySize,
          stock: total,
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      ).catch(() => {});
    } catch {}

    const logItem: InventoryLogEntry = {
      id: `inv-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      productId,
      productName: product.name,
      sku: `${product.slug ? product.slug.toUpperCase().slice(0, 8) : 'RM'}-${sizeOrKey}`,
      size: sizeOrKey,
      color: product.color || 'Standard',
      previousStock: prevStock,
      adjustment,
      newStock: nextStock,
      reason: reason || 'Manual stock adjustment',
      adminUser: `${currentAdminUser.name} (${currentAdminUser.role})`,
      timestamp: new Date().toISOString(),
    };

    setInventoryLogs((prev) => {
      const updated = [logItem, ...prev.slice(0, 199)];
      try {
        localStorage.setItem('redmode_inventory_logs', JSON.stringify(updated));
      } catch (e) {}
      return updated;
    });

    addAuditLog(
      `Adjusted stock for ${product.name} (${sizeOrKey}) by ${adjustment > 0 ? `+${adjustment}` : adjustment}. Reason: ${reason}`,
      'Inventory',
      `${product.name} (${sizeOrKey})`,
      `${prevStock}`,
      `${nextStock}`
    );

    logAdminActivity({
      adminId: currentAdminUser.id,
      adminName: currentAdminUser.name,
      role: currentAdminUser.role,
      action: `Updated inventory for '${product.name}' (${sizeOrKey}: ${adjustment > 0 ? `+${adjustment}` : adjustment} units)`,
      type: 'inventory_update',
      target: product.id,
    });
  };

  const updateReturnStatus = (
    returnId: string,
    status: ReturnStatus,
    resolutionNotes?: string
  ) => {
    let targetOrderId = '';
    setReturnsList((prev) => {
      const updated = prev.map((r) => {
        if (r.id !== returnId) return r;
        targetOrderId = r.orderId;
        const history = [
          ...(r.history || []),
          {
            status,
            timestamp: new Date().toISOString(),
            note: resolutionNotes || `Status updated to ${status} by ${currentAdminUser.name}`,
          },
        ];
        const nextReturn: ReturnRequest = {
          ...r,
          status,
          resolutionNotes: resolutionNotes || r.resolutionNotes,
          history,
        };
        try {
          setDoc(doc(db, 'returns', returnId), cleanForFirestore(nextReturn), { merge: true }).catch(() => {});
        } catch {}
        return nextReturn;
      });
      try {
        localStorage.setItem('redmode_returns_list', JSON.stringify(updated));
      } catch (e) {}
      return updated;
    });

    if (targetOrderId) {
      setOrders((prev) =>
        prev.map((o) => {
          if (o.id !== targetOrderId) return o;
          const nextOrderStatus: OrderStatus =
            status === 'Refunded'
              ? 'Returned'
              : status === 'Approved' || status === 'Pickup'
              ? 'Return Approved'
              : o.orderStatus;
          const updatedOrder: Order = {
            ...o,
            orderStatus: nextOrderStatus,
          };
          persistOrderUpdate(updatedOrder);
          return updatedOrder;
        })
      );
    }

    addAuditLog(
      `Return ${returnId} status updated to ${status}`,
      'Return',
      returnId,
      undefined,
      status
    );
  };

  const switchAdminUser = (user: AdminUser) => {
    setCurrentAdminUser(user);
    try {
      localStorage.setItem('redmode_current_admin_user', JSON.stringify(user));
    } catch (e) {}
  };

  const addAdminUser = (data: {
    name: string;
    email: string;
    mobile?: string;
    password?: string;
    role: 'Listing Admin' | 'Label Admin' | 'Listing + Label Admin';
    permissions?: string[];
  }): { success: boolean; message: string; user?: AdminUser } => {
    if (currentAdminUser.role !== 'Super Admin') {
      return { success: false, message: 'Unauthorized: Only Super Admin can create staff accounts.' };
    }

    const cleanName = data.name.trim();
    const cleanEmail = data.email.trim().toLowerCase();
    const cleanRole = data.role;

    if (!cleanName) {
      return { success: false, message: 'Please enter staff member name.' };
    }
    if (!cleanEmail || !cleanEmail.includes('@')) {
      return { success: false, message: 'Please enter a valid staff email address.' };
    }
    if (
      cleanRole !== 'Listing Admin' &&
      cleanRole !== 'Label Admin' &&
      cleanRole !== 'Listing + Label Admin'
    ) {
      return {
        success: false,
        message: 'Invalid role. Only Listing Admin, Label Admin, and Listing + Label Admin are allowed.',
      };
    }

    const emailExists = adminUsers.some(
      (u) => u.email.toLowerCase() === cleanEmail
    );
    if (emailExists) {
      return { success: false, message: `An admin account with email ${cleanEmail} already exists.` };
    }

    const rawPassword = data.password?.trim() || '';
    if (rawPassword.length < 8) {
      return { success: false, message: 'Staff password must be at least 8 characters long.' };
    }

    const newStaff: AdminUser = {
      id: `admin-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      name: cleanName,
      email: cleanEmail,
      mobile: data.mobile?.trim() || '',
      role: cleanRole,
      status: 'active',
      permissions: Array.isArray(data.permissions) ? data.permissions : undefined,
      createdAt: new Date().toISOString(),
    };

    // Persist staff credentials securely on server as salted scrypt hash (never store password in localStorage)
    fetch('/api/admin/staff-users', {
      method: 'POST',
      headers: buildAdminAuthHeaders(true),
      credentials: 'include',
      body: JSON.stringify({
        ...newStaff,
        password: rawPassword,
      }),
    }).catch(() => {});

    const updated = [...adminUsers, newStaff];
    setAdminUsers(updated);
    try {
      const safeForStorage = updated.map(({ password: _p, ...rest }) => rest);
      localStorage.setItem('redmode_admin_users', JSON.stringify(safeForStorage));
    } catch (e) {}

    addAuditLog(
      `Created staff admin account for ${newStaff.name} with role ${newStaff.role}`,
      'Settings',
      newStaff.id,
      undefined,
      newStaff.role
    );

    return {
      success: true,
      message: `Staff account created successfully for ${newStaff.name} (${newStaff.role}).`,
      user: newStaff,
    };
  };

  const updateAdminUser = (
    id: string,
    updates: Partial<{
      name: string;
      email: string;
      mobile: string;
      role: 'Listing Admin' | 'Label Admin' | 'Listing + Label Admin';
      password?: string;
      permissions?: string[];
    }>
  ): { success: boolean; message: string } => {
    if (currentAdminUser.role !== 'Super Admin') {
      return { success: false, message: 'Unauthorized: Only Super Admin can edit staff accounts.' };
    }

    const userIndex = adminUsers.findIndex((u) => u.id === id);
    if (userIndex === -1) {
      return { success: false, message: 'Admin account not found.' };
    }

    const targetUser = adminUsers[userIndex];
    if (targetUser.role === 'Super Admin') {
      return { success: false, message: 'Super Admin account details are managed in Profile & Security settings.' };
    }

    if (updates.email) {
      const cleanEmail = updates.email.trim().toLowerCase();
      const duplicate = adminUsers.some(
        (u) => u.id !== id && u.email.toLowerCase() === cleanEmail
      );
      if (duplicate) {
        return { success: false, message: `An account with email ${cleanEmail} already exists.` };
      }
    }

    if (
      updates.role &&
      updates.role !== 'Listing Admin' &&
      updates.role !== 'Label Admin' &&
      updates.role !== 'Listing + Label Admin'
    ) {
      return { success: false, message: 'Invalid role selection.' };
    }

    if (updates.password && updates.password.trim().length > 0 && updates.password.trim().length < 8) {
      return { success: false, message: 'Staff password must be at least 8 characters long.' };
    }

    const { password: updatedRawPassword, ...safeUpdates } = updates;
    const updatedUser: AdminUser = {
      ...targetUser,
      ...safeUpdates,
      name: safeUpdates.name ? safeUpdates.name.trim() : targetUser.name,
      email: safeUpdates.email ? safeUpdates.email.trim().toLowerCase() : targetUser.email,
      mobile: safeUpdates.mobile !== undefined ? safeUpdates.mobile.trim() : targetUser.mobile,
      permissions:
        safeUpdates.permissions !== undefined ? safeUpdates.permissions : targetUser.permissions,
      updatedAt: new Date().toISOString(),
    };

    fetch(`/api/admin/staff-users/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: buildAdminAuthHeaders(true),
      credentials: 'include',
      body: JSON.stringify({
        ...updatedUser,
        ...(updatedRawPassword?.trim() ? { password: updatedRawPassword.trim() } : {}),
      }),
    }).catch(() => {});

    const updatedList = [...adminUsers];
    updatedList[userIndex] = updatedUser;
    setAdminUsers(updatedList);
    try {
      const safeForStorage = updatedList.map(({ password: _p, ...rest }) => rest);
      localStorage.setItem('redmode_admin_users', JSON.stringify(safeForStorage));
    } catch (e) {}

    if (currentAdminUser.id === id) {
      setCurrentAdminUser(updatedUser);
      try {
        localStorage.setItem('redmode_current_admin_user', JSON.stringify(updatedUser));
      } catch (e) {}
    }

    addAuditLog(
      `Updated staff account: ${updatedUser.name} (${updatedUser.role})`,
      'Settings',
      updatedUser.id
    );

    return { success: true, message: `Staff account for ${updatedUser.name} updated successfully.` };
  };

  const toggleAdminUserStatus = (id: string): { success: boolean; message: string } => {
    if (currentAdminUser.role !== 'Super Admin') {
      return { success: false, message: 'Unauthorized: Only Super Admin can toggle staff account status.' };
    }

    const targetUser = adminUsers.find((u) => u.id === id);
    if (!targetUser) {
      return { success: false, message: 'Admin account not found.' };
    }

    if (targetUser.role === 'Super Admin') {
      return { success: false, message: 'Super Admin account cannot be deactivated.' };
    }

    const newStatus: 'active' | 'disabled' = targetUser.status === 'active' ? 'disabled' : 'active';
    const updatedList = adminUsers.map((u) =>
      u.id === id ? { ...u, status: newStatus, updatedAt: new Date().toISOString() } : u
    );

    fetch(`/api/admin/staff-users/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: buildAdminAuthHeaders(true),
      credentials: 'include',
      body: JSON.stringify({ status: newStatus }),
    }).catch(() => {});

    setAdminUsers(updatedList);
    try {
      const safeForStorage = updatedList.map(({ password: _p, ...rest }) => rest);
      localStorage.setItem('redmode_admin_users', JSON.stringify(safeForStorage));
    } catch (e) {}

    if (currentAdminUser.id === id) {
      const updatedCurrent = { ...currentAdminUser, status: newStatus };
      setCurrentAdminUser(updatedCurrent);
      try {
        localStorage.setItem('redmode_current_admin_user', JSON.stringify(updatedCurrent));
      } catch (e) {}
    }

    addAuditLog(
      `${newStatus === 'disabled' ? 'Deactivated' : 'Reactivated'} staff account for ${targetUser.name}`,
      'Settings',
      targetUser.id,
      targetUser.status,
      newStatus
    );

    return {
      success: true,
      message: `Account for ${targetUser.name} is now ${newStatus === 'disabled' ? 'Disabled' : 'Active'}.`,
    };
  };

  const deleteAdminUser = (id: string): { success: boolean; message: string } => {
    if (currentAdminUser.role !== 'Super Admin') {
      return { success: false, message: 'Unauthorized: Only Super Admin can remove staff accounts.' };
    }

    const targetUser = adminUsers.find((u) => u.id === id);
    if (!targetUser) {
      return { success: false, message: 'Admin account not found.' };
    }

    if (targetUser.role === 'Super Admin') {
      return { success: false, message: 'Super Admin account cannot be deleted.' };
    }

    fetch(`/api/admin/staff-users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: buildAdminAuthHeaders(false),
      credentials: 'include',
    }).catch(() => {});

    const updatedList = adminUsers.filter((u) => u.id !== id);
    setAdminUsers(updatedList);
    try {
      const safeForStorage = updatedList.map(({ password: _p, ...rest }) => rest);
      localStorage.setItem('redmode_admin_users', JSON.stringify(safeForStorage));
    } catch (e) {}

    if (currentAdminUser.id === id) {
      const superAdmin = updatedList.find((u) => u.role === 'Super Admin') || INITIAL_ADMIN_USERS[0];
      setCurrentAdminUser(superAdmin);
      try {
        localStorage.setItem('redmode_current_admin_user', JSON.stringify(superAdmin));
      } catch (e) {}
    }

    addAuditLog(
      `Removed staff admin account: ${targetUser.name} (${targetUser.email})`,
      'Settings',
      targetUser.id
    );

    return { success: true, message: `Staff account for ${targetUser.name} has been removed.` };
  };

  const updateCustomerNote = (phoneOrId: string, note: string) => {
    setCustomerNotes((prev) => {
      const updated = { ...prev, [phoneOrId]: note };
      try {
        localStorage.setItem('redmode_customer_notes', JSON.stringify(updated));
      } catch (e) {}
      return updated;
    });
    addAuditLog(`Updated internal note for customer ${phoneOrId}`, 'Customer', phoneOrId);
  };

  // COD & Genuine RTO Rule Engine
  const getCustomerCodEligibility = (phone: string): { codAvailable: boolean; message: string } => {
    const cleanPhone = normalizeMobile(phone);
    if (!cleanPhone || cleanPhone.length < 10) {
      return { codAvailable: true, message: '' };
    }

    // 1. Admin manual override takes precedence
    if (codOverrides[cleanPhone] !== undefined) {
      const allowed = codOverrides[cleanPhone];
      return {
        codAvailable: allowed,
        message: allowed ? '' : 'COD Not Available',
      };
    }

    // 2. Evaluate chronological customer order history
    const customerOrders = orders
      .filter((o) => {
        const p = normalizeMobile(o.customer?.mobile || o.customer?.phone || '');
        return p === cleanPhone;
      })
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

    if (customerOrders.length === 0) {
      return { codAvailable: true, message: '' };
    }

    let codRestricted = false;

    for (const order of customerOrders) {
      const isCOD = (order.paymentMode || order.paymentMethod || '').toUpperCase() === 'COD';
      const isGenuineRTO =
        Boolean(order.rtoInfo?.isRto) ||
        (order.orderStatus === 'Cancelled' && Boolean(order.rtoInfo?.reason)) ||
        (order.shipment_status || '').toUpperCase().includes('RTO');

      // Rule: If a COD order becomes genuine RTO after dispatch/delivery attempts
      // Normal pre-dispatch cancellations have no rtoInfo.isRto and do NOT trigger this.
      if (isCOD && isGenuineRTO) {
        codRestricted = true;
      }

      // Re-enable COD rule: When subsequent PREPAID order is successfully Delivered/Completed
      const isPrepaid = (order.paymentMode || order.paymentMethod || '').toUpperCase() === 'PREPAID';
      const rawStatus = (order.orderStatus || '').toLowerCase();
      const isDelivered =
        rawStatus === 'delivered' ||
        rawStatus === 'completed' ||
        (order.shipment_status || '').toLowerCase().includes('delivered');

      if (codRestricted && isPrepaid && isDelivered) {
        codRestricted = false;
      }
    }

    return {
      codAvailable: !codRestricted,
      message: codRestricted ? 'COD Not Available' : '',
    };
  };

  const getCustomerPreviousRtoReason = (phone: string): string | null => {
    const cleanPhone = normalizeMobile(phone);
    if (!cleanPhone || cleanPhone.length < 10) return null;

    // Look for previous genuine RTO orders for this customer (newest first)
    const rtoOrders = orders
      .filter((o) => {
        const p = normalizeMobile(o.customer?.mobile || o.customer?.phone || '');
        if (p !== cleanPhone) return false;
        return Boolean(o.rtoInfo?.isRto && o.rtoInfo?.reason);
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    if (rtoOrders.length > 0 && rtoOrders[0].rtoInfo?.reason) {
      return rtoOrders[0].rtoInfo.reason;
    }

    return null;
  };

  const markOrderAsRto = (orderId: string, reason: string, courierRemarks?: string) => {
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== orderId) return o;
        if (o.orderStatus !== 'Cancelled' && (o.orderStatus as any) !== 'CANCELLED') {
          restoreOrderInventory(o);
        }
        const updated: Order = {
          ...o,
          orderStatus: 'Cancelled',
          rtoInfo: {
            isRto: true,
            reason,
            markedAt: new Date().toISOString(),
            courierRemarks: courierRemarks || 'Courier Delivery Failed - Returned to Origin',
          },
          ...({ inventoryRestored: true } as any),
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );
    addAuditLog(`Order marked as Genuine RTO. Reason: ${reason}`, 'Order', orderId, undefined, reason);
  };

  const setCustomerCodOverride = (phone: string, allowed: boolean) => {
    const clean = normalizeMobile(phone);
    if (!clean) return;
    setCodOverrides((prev) => ({
      ...prev,
      [clean]: allowed,
    }));
    addAuditLog(`Admin updated COD override for customer ${clean} to ${allowed ? 'ALLOWED' : 'RESTRICTED'}`, 'Customer', clean);
  };

  const exportOrdersToCSV = (
    selectedOrdersList?: Order[],
    dateOptions?: {
      preset?: 'all' | 'today' | 'yesterday' | '7days' | '30days' | 'this_month' | 'last_month' | 'custom';
      startDate?: string;
      endDate?: string;
    }
  ): { count: number; filename: string } => {
    let target = selectedOrdersList && selectedOrdersList.length > 0 ? selectedOrdersList : orders;

    let dateSlug = '';
    if (dateOptions && dateOptions.preset && dateOptions.preset !== 'all') {
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const oneDayMs = 24 * 60 * 60 * 1000;

      target = target.filter((o) => {
        const t = new Date(o.createdAt).getTime();
        if (isNaN(t)) return false;

        switch (dateOptions.preset) {
          case 'today':
            return t >= startOfToday;
          case 'yesterday':
            return t >= startOfToday - oneDayMs && t < startOfToday;
          case '7days':
            return t >= startOfToday - 7 * oneDayMs;
          case '30days':
            return t >= startOfToday - 30 * oneDayMs;
          case 'this_month': {
            const d = new Date(t);
            return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
          }
          case 'last_month': {
            const d = new Date(t);
            const prevMonth = now.getMonth() === 0 ? 11 : now.getMonth() - 1;
            const prevYear = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
            return d.getFullYear() === prevYear && d.getMonth() === prevMonth;
          }
          case 'custom': {
            if (dateOptions.startDate) {
              const startT = new Date(dateOptions.startDate).setHours(0, 0, 0, 0);
              if (t < startT) return false;
            }
            if (dateOptions.endDate) {
              const endT = new Date(dateOptions.endDate).setHours(23, 59, 59, 999);
              if (t > endT) return false;
            }
            return true;
          }
          default:
            return true;
        }
      });

      if (dateOptions.preset === 'custom' && dateOptions.startDate && dateOptions.endDate) {
        dateSlug = `_${dateOptions.startDate}_to_${dateOptions.endDate}`;
      } else {
        dateSlug = `_${dateOptions.preset}`;
      }
    }

    const headers = [
      'Order ID',
      'Order Date & Time',
      'Order Status',
      'Customer Name',
      'Mobile / Phone',
      'Email',
      'House / Flat / Building',
      'Street / Locality',
      'Landmark',
      'Full Shipping Address',
      'City',
      'State',
      'Pincode',
      'Country',
      'Ordered Items Summary',
      'Detailed Items Breakdown (Name | SKU | Size | Qty | Price)',
      'Total Line Items Count',
      'Total Item Quantity (Units)',
      'Subtotal (INR)',
      'Discount (INR)',
      'GST Tax (INR)',
      'Shipping / Delivery Charge (INR)',
      'Total Order Amount (INR)',
      'Payment Mode',
      'Payment Status',
      'Payment / Razorpay Transaction ID',
      'COD Verification Status',
      'Customer WhatsApp Confirmation',
      'Assigned Courier Partner',
      'AWB Tracking Number',
      'Shipment Tracking Status',
      'Package Weight (kg)',
      'Package Dimensions L x W x H (cm)',
      'Estimated Shipping Cost (INR)',
      'Ready To Dispatch (RTD) Date',
      'Shipping Label Downloaded',
      'NDR Exception Information',
      'RTO Information',
      'Internal Admin Notes',
      'Order Timestamp (ISO)',
    ];

    const escapeCSV = (val: string | number | undefined | null) => {
      if (val === undefined || val === null) return '""';
      const s = String(val).replace(/"/g, '""');
      return `"${s}"`;
    };

    const rows = target.map((o) => {
      const customerName = (o.customer.name || `${o.customer.firstName || ''} ${o.customer.lastName || ''}`).trim() || 'Valued Customer';
      const customerMobile = o.customer.mobile || o.customer.phone || '';
      const customerEmail = o.customer.email || '';
      const house = o.customer.house || '';
      const street = o.customer.street || '';
      const landmark = o.customer.landmark || '';
      const fullAddress = [house, street, landmark].filter(Boolean).join(', ') || '';
      const city = o.customer.city || '';
      const state = o.customer.state || '';
      const pincode = o.customer.pincode || '';
      const country = o.customer.country || 'India';

      const itemsSummary = o.items.map((i) => `${i.name} (Qty: ${i.quantity || 1})`).join('; ');
      const detailedItems = o.items
        .map((i) => `${i.name} [SKU: ${i.sku || 'N/A'}] [Size: ${i.size || 'Free'}] [Qty: ${i.quantity || 1}] [Price: ₹${i.price || 0}]`)
        .join(' | ');

      const totalLineItems = o.items.length;
      const totalUnits = o.items.reduce((acc, it) => acc + (it.quantity || 1), 0);
      const subtotal = o.subtotal ?? (o.total - (o.deliveryCharge || 0) + (o.discount || 0));
      const discount = o.discount || 0;
      const gst = o.gst || 0;
      const deliveryCharge = o.deliveryCharge || 0;
      const total = o.total;

      const paymentMode = o.paymentMode || 'COD';
      const paymentStatus = o.paymentStatus || (paymentMode === 'Prepaid' ? 'Paid' : 'COD');
      const paymentId = o.razorpayPaymentId || o.razorpayOrderId || '';

      const codVerification = o.codVerificationStatus || (paymentMode === 'COD' ? 'UNVERIFIED' : 'N/A');
      const waConfirmation = o.customerConfirmed ? 'Confirmed' : (o.whatsappStatus || 'Pending');

      const awb = o.awb_number || o.shipmozo?.awb || '';
      const courier = o.selected_courier_name || o.shipmozo?.courier || (awb ? 'Delhivery Surface' : 'Unassigned');
      const shipmentStatus = o.shipment_status || o.shipmozo?.status || (awb ? 'Manifested' : 'Pending');

      const weightKg = o.final_package_weight || o.final_package_weight_kg || 0.5;
      const dimensions = `${o.final_package_length || o.final_package_length_cm || 25}x${o.final_package_width || o.final_package_width_cm || 20}x${o.final_package_height || o.final_package_height_cm || 5}`;
      const estimatedCost = o.estimated_shipping_cost || 0;

      const rtdDate = o.rtdAt ? new Date(o.rtdAt).toLocaleString('en-IN') : (o.acceptedAt ? new Date(o.acceptedAt).toLocaleString('en-IN') : '');
      const labelDownloaded = o.labelDownloaded ? 'Yes' : 'No';

      const ndr = o.ndrInfo?.hasNdr ? (o.ndrInfo.reason || 'NDR Exception') : 'None';
      const rto = o.rtoInfo?.isRto ? `RTO: ${o.rtoInfo.reason || 'Returned to Origin'}` : 'None';
      const notes = o.internalNotes || '';

      let formattedDate = o.createdAt;
      try {
        formattedDate = new Date(o.createdAt).toLocaleString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        });
      } catch {}

      return [
        escapeCSV(o.id),
        escapeCSV(formattedDate),
        escapeCSV(o.orderStatus),
        escapeCSV(customerName),
        escapeCSV(customerMobile),
        escapeCSV(customerEmail),
        escapeCSV(house),
        escapeCSV(street),
        escapeCSV(landmark),
        escapeCSV(fullAddress),
        escapeCSV(city),
        escapeCSV(state),
        escapeCSV(pincode),
        escapeCSV(country),
        escapeCSV(itemsSummary),
        escapeCSV(detailedItems),
        totalLineItems,
        totalUnits,
        subtotal,
        discount,
        gst,
        deliveryCharge,
        total,
        escapeCSV(paymentMode),
        escapeCSV(paymentStatus),
        escapeCSV(paymentId),
        escapeCSV(codVerification),
        escapeCSV(waConfirmation),
        escapeCSV(courier),
        escapeCSV(awb),
        escapeCSV(shipmentStatus),
        weightKg,
        escapeCSV(dimensions),
        estimatedCost,
        escapeCSV(rtdDate),
        escapeCSV(labelDownloaded),
        escapeCSV(ndr),
        escapeCSV(rto),
        escapeCSV(notes),
        escapeCSV(o.createdAt),
      ];
    });

    const csvContent = [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    const filename = `REDMODE_Orders_History_Export${dateSlug}_${new Date().toISOString().slice(0, 10)}.csv`;
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    return { count: target.length, filename };
  };

  // Direct Carrier Shipment Creation
  const createShipmozoShipment = (orderId: string, courierName: string) => {
    const courierCode = courierName.replace(/[^A-Za-z]/g, '').substring(0, 3).toUpperCase() || 'EXP';
    const awbNumber = `${courierCode}-${Math.floor(10000000 + Math.random() * 90000000)}`;

    const deliveryDate = new Date();
    deliveryDate.setDate(deliveryDate.getDate() + 3);

    setOrders((prev) =>
      prev.map((order) => {
        if (order.id !== orderId) return order;

        const updated: Order = {
          ...order,
          orderStatus: 'BOOKED',
          awb_number: awbNumber,
          selected_courier_name: courierName,
          shipmozo: {
            courier: courierName,
            awb: awbNumber,
            trackingUrl: `https://redmode.in/track?awb=${awbNumber}`,
            status: 'Booked',
            labelGenerated: true,
            shippedAt: new Date().toISOString(),
            estimatedDelivery: deliveryDate.toISOString().split('T')[0],
            history: [
              {
                status: 'Dispatched via Courier Partner',
                location: 'REDMODE B2C Hub, Meerut (250002)',
                timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                note: `Air Waybill ${awbNumber} allocated with ${courierName}`,
              },
            ],
          },
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );
  };

  // Direct Delhivery & Multi-Carrier Logistics Shipment Creation
  const createDelhiveryShipment = (
    orderId: string,
    mode: 'Surface' | 'Express' = 'Surface'
  ): { success: boolean; awb: string; courier: string; message: string } => {
    const activeChannel = settings.activeShippingChannelId
      ? settings.shippingChannels?.find(
          (c) => c.id === settings.activeShippingChannelId && c.enabled !== false
        )
      : undefined;

    // Generate courier AWB based on active provider (or standard manual AWB if couriers are deactivated)
    const awbNumber = generateAwbForChannel(activeChannel);

    const deliveryDays = mode === 'Express' ? 2 : 4;
    const deliveryDate = new Date();
    deliveryDate.setDate(deliveryDate.getDate() + deliveryDays);
    const courierTitle =
      activeChannel?.name ||
      (activeChannel === undefined ? 'Manual Store Dispatch' : mode === 'Express' ? 'Delhivery Express Air' : 'Delhivery Surface Logistics');
    const trackingUrl = activeChannel?.trackingUrlTemplate
      ? activeChannel.trackingUrlTemplate.replace('{{awb}}', awbNumber)
      : `https://www.delhivery.com/track/package/${awbNumber}`;

    const originHub = (activeChannel?.warehouseName || settings.delhiverySettings?.warehouseName)
      ? `${activeChannel?.warehouseName || settings.delhiverySettings?.warehouseName}, Meerut (${activeChannel?.pickupPincode || settings.delhiverySettings?.pickupPincode || '250002'})`
      : 'REDMODE B2C, Meerut (250002)';

    let targetOrderRef: Order | undefined;
    setOrders((prev) =>
      prev.map((order) => {
        if (order.id !== orderId) return order;

        const updated: Order = {
          ...order,
          orderStatus: 'Shipped',
          awb_number: awbNumber,
          selected_courier_name: courierTitle,
          shipment_status: 'Shipped',
          shipmozo: {
            courier: courierTitle,
            awb: awbNumber,
            trackingUrl,
            status: 'Shipped',
            labelGenerated: true,
            shippedAt: new Date().toISOString(),
            estimatedDelivery: deliveryDate.toISOString().split('T')[0],
            history: [
              {
                status: 'Waybill Generated & Manifested',
                location: originHub,
                timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                note: `Official ${courierTitle} AWB #${awbNumber} generated for ${originHub}. Ready for dispatch courier pickup.`,
              },
            ],
          },
        };
        targetOrderRef = updated;
        persistOrderUpdate(updated);
        return updated;
      })
    );

    // Invoke server-side Delhivery CMU shipment creation endpoint ONLY when Delhivery is the active enabled courier
    if (targetOrderRef && activeChannel && activeChannel.provider === 'delhivery' && activeChannel.enabled !== false) {
      manifestOrderOnDelhivery(targetOrderRef, activeChannel, mode);
    }

    return {
      success: true,
      awb: awbNumber,
      courier: courierTitle,
      message: `Shipment created successfully! AWB: ${awbNumber}`,
    };
  };

  const updateDelhiverySettings = (newDelhivery: Partial<DelhiverySettings>) => {
    setSettings((prev) => {
      const current = prev.delhiverySettings || INITIAL_SETTINGS.delhiverySettings!;
      const mergedDelhivery = {
        ...current,
        ...newDelhivery,
        apiToken: cleanIntegrationCredential(newDelhivery.apiToken !== undefined ? newDelhivery.apiToken : current.apiToken),
      };
      const updatedChannels = Array.isArray(prev.shippingChannels)
        ? prev.shippingChannels.map((c) =>
            c.provider === 'delhivery'
              ? {
                  ...c,
                  apiKey: mergedDelhivery.apiToken || c.apiKey,
                  clientId: mergedDelhivery.clientName || c.clientId,
                  warehouseName: mergedDelhivery.warehouseName || c.warehouseName,
                  pickupPincode: mergedDelhivery.pickupPincode || c.pickupPincode,
                  pickupAddress: mergedDelhivery.pickupAddress || c.pickupAddress,
                  pickupPhone: mergedDelhivery.pickupPhone || c.pickupPhone,
                  environment: mergedDelhivery.environment || c.environment,
                }
              : c
          )
        : prev.shippingChannels;

      const updated = {
        ...prev,
        delhiverySettings: mergedDelhivery,
        shippingChannels: updatedChannels,
      };
      try {
        localStorage.setItem('redmode_settings', JSON.stringify(updated));
      } catch (e) {
        console.warn('Failed to save settings:', e);
      }
      try {
        setDoc(doc(db, 'settings', 'store_settings'), sanitizeSettingsForPublicFirestore(updated), { merge: true }).catch(() => {});
      } catch {}
      syncIntegrationsToServer(updated);
      return updated;
    });
  };

  const updateShippingChannels = (
    channels: ShippingChannelConfig[],
    activeChannelId?: string
  ): Promise<{ success: boolean; error?: string }> => {
    return new Promise((resolve) => {
      let syncTriggered = false;
      setSettings((prev) => {
        const targetActiveId =
          activeChannelId !== undefined ? activeChannelId : prev.activeShippingChannelId || '';

        const updatedChannels = channels.map((c) => ({
          ...c,
          apiKey: cleanIntegrationCredential(c.apiKey),
          apiSecret: cleanIntegrationCredential(c.apiSecret),
          clientId: (c.clientId || '').trim(),
          warehouseName: (c.warehouseName || '').trim(),
          pickupPincode: (c.pickupPincode || '').trim(),
          isPrimary: Boolean(targetActiveId && c.id === targetActiveId),
          enabled: targetActiveId && c.id === targetActiveId ? true : c.enabled,
        }));

        // Track permanently deleted courier IDs (and un-mark any newly re-added IDs)
        const currentIds = new Set(updatedChannels.map((c) => c.id));
        const prevIds = (prev.shippingChannels || []).map((c) => c.id);
        const newlyDeleted = prevIds.filter((id) => !currentIds.has(id));
        const nextDeletedShippingIds = Array.from(
          new Set([...(prev.deletedShippingChannelIds || []), ...newlyDeleted])
        ).filter((id) => !currentIds.has(id));

        const activeChannel = targetActiveId
          ? updatedChannels.find((c) => c.id === targetActiveId)
          : undefined;

        // Keep delhiverySettings in sync if Delhivery exists, or clear if deleted
        const delhiveryCh = updatedChannels.find((c) => c.provider === 'delhivery');
        const syncChannel = activeChannel?.provider === 'delhivery' ? activeChannel : delhiveryCh;
        const updatedDelhivery = syncChannel
          ? {
              ...prev.delhiverySettings,
              enabled: Boolean(activeChannel?.id === syncChannel.id && syncChannel.enabled !== false),
              apiToken: syncChannel.apiKey,
              clientName: syncChannel.clientId || prev.delhiverySettings?.clientName || 'Redmode',
              warehouseName: syncChannel.warehouseName || prev.delhiverySettings?.warehouseName || 'REDMODE B2C',
              pickupPincode: syncChannel.pickupPincode || prev.delhiverySettings?.pickupPincode || '250002',
              pickupAddress: syncChannel.pickupAddress || prev.delhiverySettings?.pickupAddress || '',
              pickupPhone: syncChannel.pickupPhone || prev.delhiverySettings?.pickupPhone || '7302797464',
              environment: (syncChannel.environment || 'production') as 'production' | 'staging',
              defaultShippingMode: (syncChannel.shippingMode === 'Express' ? 'Express' : 'Surface') as 'Surface' | 'Express',
              codRemittanceCycle: (syncChannel.codRemittanceCycle || 'T+2') as 'T+2' | 'Weekly' | 'Bi-Weekly',
              autoGenerateLabel: true,
            }
          : {
              ...(prev.delhiverySettings || INITIAL_SETTINGS.delhiverySettings!),
              enabled: false,
              apiToken: '',
            };

        const updated: StoreSettings = {
          ...prev,
          shippingChannels: updatedChannels,
          activeShippingChannelId: targetActiveId,
          deletedShippingChannelIds: nextDeletedShippingIds,
          delhiverySettings: updatedDelhivery,
        };
        try {
          localStorage.setItem('redmode_settings', JSON.stringify(updated));
        } catch (e) {
          console.warn('Failed to save settings:', e);
        }
        try {
          setDoc(doc(db, 'settings', 'store_settings'), sanitizeSettingsForPublicFirestore(updated), { merge: true }).catch(() => {});
        } catch {}
        if (!syncTriggered) {
          syncTriggered = true;
          syncIntegrationsToServer(updated).then(resolve);
        }
        return updated;
      });
    });
  };

  const updatePaymentGateways = (
    gateways: PaymentGatewayConfig[],
    activeDomesticId?: string,
    activeInternationalId?: string
  ): Promise<{ success: boolean; error?: string }> => {
    return new Promise((resolve) => {
      let syncTriggered = false;
      setSettings((prev) => {
        const targetDomesticId =
          activeDomesticId !== undefined
            ? activeDomesticId
            : prev.activePaymentGatewayId || '';

        const targetInternationalId =
          activeInternationalId !== undefined
            ? activeInternationalId
            : prev.activeInternationalGatewayId || '';

        const updatedGateways = gateways.map((g) => ({
          ...g,
          apiKey: cleanIntegrationCredential(g.apiKey),
          apiSecret: cleanIntegrationCredential(g.apiSecret),
          webhookSecret: cleanIntegrationCredential(g.webhookSecret),
          merchantName: (g.merchantName || 'REDMODE').trim(),
          isPrimary: Boolean(targetDomesticId && g.id === targetDomesticId),
        }));

        // Track permanently deleted gateway IDs (and un-mark any re-added IDs)
        const currentIds = new Set(updatedGateways.map((g) => g.id));
        const prevIds = (prev.paymentGateways || []).map((g) => g.id);
        const newlyDeleted = prevIds.filter((id) => !currentIds.has(id));
        const nextDeletedPaymentIds = Array.from(
          new Set([...(prev.deletedPaymentGatewayIds || []), ...newlyDeleted])
        ).filter((id) => !currentIds.has(id));

        // Keep razorpaySettings in sync (or clear if Razorpay gateway was deleted)
        const activeRazorpay =
          updatedGateways.find((g) => g.provider === 'razorpay' && g.id === targetDomesticId && g.enabled) ||
          updatedGateways.find((g) => g.provider === 'razorpay');

        const updatedRazorpaySettings = activeRazorpay
          ? {
              enabled: activeRazorpay.enabled,
              keyId: activeRazorpay.apiKey,
              keySecret: activeRazorpay.apiSecret || '',
              merchantName: activeRazorpay.merchantName || 'REDMODE',
              themeColor: activeRazorpay.themeColor || '#111827',
              mode: (activeRazorpay.apiKey.startsWith('rzp_live') ? 'live' : activeRazorpay.mode) as
                | 'test'
                | 'live',
            }
          : {
              ...(prev.razorpaySettings || INITIAL_SETTINGS.razorpaySettings!),
              enabled: false,
              keyId: '',
              keySecret: '',
            };

        const updated: StoreSettings = {
          ...prev,
          paymentGateways: updatedGateways,
          activePaymentGatewayId: targetDomesticId,
          activeInternationalGatewayId: targetInternationalId,
          deletedPaymentGatewayIds: nextDeletedPaymentIds,
          razorpaySettings: updatedRazorpaySettings,
        };

        try {
          localStorage.setItem('redmode_settings', JSON.stringify(updated));
        } catch (e) {
          console.warn('Failed to save payment gateway settings:', e);
        }
        try {
          setDoc(doc(db, 'settings', 'store_settings'), sanitizeSettingsForPublicFirestore(updated), { merge: true }).catch(() => {});
        } catch {}
        if (!syncTriggered) {
          syncTriggered = true;
          syncIntegrationsToServer(updated).then(resolve);
        }
        return updated;
      });
    });
  };

  const updateWhatsAppSettings = (
    newWhatsApp: Partial<WhatsAppSettings> & { __delete?: boolean }
  ): Promise<{ success: boolean; error?: string }> => {
    return new Promise((resolve) => {
      let syncTriggered = false;
      setSettings((prev) => {
        const isDeleting = Boolean(newWhatsApp.__delete);
        const { __delete: _ignored, ...cleanFields } = newWhatsApp as any;
        const current = prev.whatsappSettings || INITIAL_SETTINGS.whatsappSettings!;
        const wasEnabled = current.enabled !== false;
        const nextEnabled = isDeleting
          ? false
          : cleanFields.enabled !== undefined
          ? Boolean(cleanFields.enabled)
          : wasEnabled;
        const mergedWhatsApp: WhatsAppSettings = isDeleting
          ? {
              ...current,
              enabled: false,
              provider: 'meta_cloud_api',
              accessToken: '',
              phoneNumberId: '',
              wabaId: '',
              phoneNumber: '',
              webhookVerifyToken: '',
            }
          : {
              ...current,
              ...cleanFields,
              enabled: nextEnabled,
              automationEnabledAt:
                !wasEnabled && nextEnabled
                  ? new Date().toISOString()
                  : cleanFields.automationEnabledAt || current.automationEnabledAt,
              accessToken: cleanIntegrationCredential(
                cleanFields.accessToken !== undefined ? cleanFields.accessToken : current.accessToken
              ),
              phoneNumberId: (
                cleanFields.phoneNumberId !== undefined ? cleanFields.phoneNumberId : current.phoneNumberId || ''
              ).trim(),
              wabaId: (cleanFields.wabaId !== undefined ? cleanFields.wabaId : current.wabaId || '').trim(),
            };

        // Cross-sync Meta WhatsApp credentials with smsSettings.meta_whatsapp (if it exists)
        const currentSms = prev.smsSettings || INITIAL_SETTINGS.smsSettings!;
        const syncedGateways = Array.isArray(currentSms.gateways)
          ? currentSms.gateways.map((g) =>
              g.provider === 'meta_whatsapp'
                ? {
                    ...g,
                    phoneNumberId: isDeleting ? '' : mergedWhatsApp.phoneNumberId || g.phoneNumberId,
                    wabaId: isDeleting ? '' : mergedWhatsApp.wabaId || g.wabaId,
                    accessToken: isDeleting ? '' : mergedWhatsApp.accessToken || g.accessToken,
                  }
                : g
            )
          : currentSms.gateways;
        const updated: StoreSettings = {
          ...prev,
          whatsappSettings: mergedWhatsApp,
          whatsappIntegrationDeleted: isDeleting
            ? true
            : Boolean(mergedWhatsApp.enabled || mergedWhatsApp.accessToken)
            ? false
            : prev.whatsappIntegrationDeleted,
          smsSettings: {
            ...currentSms,
            gateways: syncedGateways,
          },
        };
        try {
          localStorage.setItem('redmode_settings', JSON.stringify(updated));
        } catch (e) {
          console.warn('Failed to save settings:', e);
        }
        try {
          setDoc(doc(db, 'settings', 'store_settings'), sanitizeSettingsForPublicFirestore(updated), { merge: true }).catch(() => {});
        } catch {}
        if (!syncTriggered) {
          syncTriggered = true;
          syncIntegrationsToServer(updated).then(resolve);
        }
        return updated;
      });
    });
  };

  const updateSmsSettings = (
    newSms: Partial<SmsIntegrationSettings>
  ): Promise<{ success: boolean; error?: string }> => {
    return new Promise((resolve) => {
      let syncTriggered = false;
      setSettings((prev) => {
        const current = prev.smsSettings || INITIAL_SETTINGS.smsSettings!;
        const nextGateways = Array.isArray(newSms.gateways)
          ? newSms.gateways.map((g) => ({
              ...g,
              apiKey: cleanIntegrationCredential(g.apiKey),
              accessToken: cleanIntegrationCredential(g.accessToken),
              phoneNumberId: (g.phoneNumberId || '').trim(),
              wabaId: (g.wabaId || '').trim(),
            }))
          : current.gateways;

        // Track permanently deleted SMS/OTP gateway IDs
        const currentIds = new Set(nextGateways.map((g) => g.id));
        const prevIds = (current.gateways || []).map((g) => g.id);
        const newlyDeleted = prevIds.filter((id) => !currentIds.has(id));
        const nextDeletedSmsIds = Array.from(
          new Set([...(prev.deletedSmsGatewayIds || []), ...newlyDeleted])
        ).filter((id) => !currentIds.has(id));

        const updatedSms: SmsIntegrationSettings = {
          ...current,
          ...newSms,
          gateways: nextGateways,
        };
        // Cross-sync Meta WhatsApp credentials back to whatsappSettings (only if meta_whatsapp exists & has values)
        const metaGw = updatedSms.gateways?.find((g) => g.provider === 'meta_whatsapp');
        const currentWa = prev.whatsappSettings || INITIAL_SETTINGS.whatsappSettings!;
        const syncedWa = metaGw
          ? {
              ...currentWa,
              phoneNumberId: metaGw.phoneNumberId || currentWa.phoneNumberId,
              wabaId: metaGw.wabaId || currentWa.wabaId,
              accessToken: metaGw.accessToken || currentWa.accessToken,
            }
          : currentWa;

        const updated: StoreSettings = {
          ...prev,
          smsSettings: updatedSms,
          deletedSmsGatewayIds: nextDeletedSmsIds,
          whatsappSettings: syncedWa,
        };
        try {
          localStorage.setItem('redmode_settings', JSON.stringify(updated));
        } catch (e) {
          console.warn('Failed to save settings:', e);
        }
        try {
          setDoc(doc(db, 'settings', 'store_settings'), sanitizeSettingsForPublicFirestore(updated), { merge: true }).catch(() => {});
        } catch {}

        if (!syncTriggered) {
          syncTriggered = true;
          const adminToken = getAdminAuthToken();
          const smsPostPromise: Promise<{ success: boolean; error?: string }> = adminToken
            ? fetch('/api/admin/sms-settings', {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${adminToken}`,
                },
                credentials: 'include',
                body: JSON.stringify(updatedSms),
              })
                .then(async (res) => {
                  const data = await res.json().catch(() => null);
                  if (!res.ok || data?.success === false) {
                    return {
                      success: false,
                      error: data?.message || `Failed to save SMS settings (HTTP ${res.status}).`,
                    };
                  }
                  return { success: true };
                })
                .catch((err: any) => ({
                  success: false,
                  error: err?.message || 'Network error while saving SMS settings.',
                }))
            : Promise.resolve({ success: true });

          Promise.all([syncIntegrationsToServer(updated), smsPostPromise]).then(
            ([configRes, smsRes]) => {
              if (!configRes.success) {
                resolve(configRes);
              } else if (!smsRes.success) {
                resolve(smsRes);
              } else {
                resolve({ success: true });
              }
            }
          );
        }

        return updated;
      });
    });
  };

  // Direct Courier Rate Calculator & Available Logistics Partners
  const fetchAvailableCouriers = async (
    order: Order,
    packageSpecs?: {
      weight_kg?: number;
      length_cm?: number;
      width_cm?: number;
      height_cm?: number;
    }
  ) => {
    const weightKg = packageSpecs?.weight_kg ?? order.final_package_weight ?? 0.35;
    const isCod = order.paymentMode === 'COD';

    const couriers: CourierOption[] = [
      {
        courier_id: 1,
        courier_name: 'Delhivery Surface',
        service_name: 'Surface Express (3-5 Days)',
        rate: Math.round(45 + weightKg * 15),
        shipping_charges: Math.round(40 + weightKg * 12),
        gst: Math.round((40 + weightKg * 12) * 0.18),
        total_charges: Math.round((40 + weightKg * 12) * 1.18),
        expected_delivery: '3-4 business days',
        cod_charges: isCod ? 30 : 0,
      },
      {
        courier_id: 2,
        courier_name: 'Delhivery Express Air',
        service_name: 'Air Cargo Express (1-2 Days)',
        rate: Math.round(75 + weightKg * 25),
        shipping_charges: Math.round(65 + weightKg * 20),
        gst: Math.round((65 + weightKg * 20) * 0.18),
        total_charges: Math.round((65 + weightKg * 20) * 1.18),
        expected_delivery: '1-2 business days',
        cod_charges: isCod ? 35 : 0,
      },
      {
        courier_id: 3,
        courier_name: 'Blue Dart Air',
        service_name: 'Priority Domestic Air Express',
        rate: Math.round(89 + weightKg * 30),
        shipping_charges: Math.round(78 + weightKg * 25),
        gst: Math.round((78 + weightKg * 25) * 0.18),
        total_charges: Math.round((78 + weightKg * 25) * 1.18),
        expected_delivery: '24-48 hours',
        cod_charges: isCod ? 40 : 0,
      },
      {
        courier_id: 4,
        courier_name: 'DTDC Premium Express',
        service_name: 'Standard Surface',
        rate: Math.round(55 + weightKg * 15),
        shipping_charges: Math.round(48 + weightKg * 12),
        gst: Math.round((48 + weightKg * 12) * 0.18),
        total_charges: Math.round((48 + weightKg * 12) * 1.18),
        expected_delivery: '3-4 business days',
        cod_charges: isCod ? 30 : 0,
      },
      {
        courier_id: 5,
        courier_name: 'Xpressbees Surface',
        service_name: 'E-commerce Standard',
        rate: Math.round(42 + weightKg * 12),
        shipping_charges: Math.round(36 + weightKg * 10),
        gst: Math.round((36 + weightKg * 10) * 0.18),
        total_charges: Math.round((36 + weightKg * 10) * 1.18),
        expected_delivery: '4-5 business days',
        cod_charges: isCod ? 25 : 0,
      },
      {
        courier_id: 6,
        courier_name: 'India Post Speed Post',
        service_name: 'Government Postal Service',
        rate: Math.round(39 + weightKg * 10),
        shipping_charges: Math.round(34 + weightKg * 8),
        gst: Math.round((34 + weightKg * 8) * 0.18),
        total_charges: Math.round((34 + weightKg * 8) * 1.18),
        expected_delivery: '4-6 business days',
        cod_charges: isCod ? 25 : 0,
      },
    ];

    return {
      configured: true,
      success: true,
      message: `${couriers.length} courier partners ready for dispatch`,
      couriers,
    };
  };

  // Direct Courier Assignment & AWB Generation
  const bookShipmozoOrder = async (
    orderId: string,
    courierId: number | string,
    courierName: string,
    packageDetails?: {
      final_package_weight?: number;
      final_package_length?: number;
      final_package_width?: number;
      final_package_height?: number;
      estimated_shipping_cost?: number;
    }
  ): Promise<{ success: boolean; message: string }> => {
    const targetOrder = orders.find((o) => o.id === orderId);
    if (!targetOrder) {
      return { success: false, message: `Order ${orderId} not found` };
    }

    if (!courierId) {
      return { success: false, message: 'Please select a Courier Partner first.' };
    }

    const courierCode = courierName.replace(/[^A-Za-z]/g, '').substring(0, 3).toUpperCase() || 'EXP';
    const awbNumber = `${courierCode}-${Math.floor(10000000 + Math.random() * 90000000)}`;
    const estDelivery = new Date();
    estDelivery.setDate(estDelivery.getDate() + 3);

    setOrders((prev) =>
      prev.map((order) => {
        if (order.id !== orderId) return order;

        const updated: Order = {
          ...order,
          orderStatus: 'BOOKED',
          final_package_weight: packageDetails?.final_package_weight ?? order.final_package_weight ?? 0.35,
          final_package_length: packageDetails?.final_package_length ?? order.final_package_length ?? 30,
          final_package_width: packageDetails?.final_package_width ?? order.final_package_width ?? 24,
          final_package_height: packageDetails?.final_package_height ?? order.final_package_height ?? 4,
          estimated_shipping_cost: packageDetails?.estimated_shipping_cost ?? order.estimated_shipping_cost ?? 55,
          selected_courier_id: courierId,
          selected_courier_name: courierName,
          awb_number: awbNumber,
          shipment_status: 'BOOKED',
          label_url_or_data: `/api/shipping/label/${awbNumber}`,
          shipmozo: {
            courierId: courierId,
            courier: courierName,
            awb: awbNumber,
            trackingUrl: `https://redmode.in/track?awb=${awbNumber}`,
            status: 'Booked',
            labelGenerated: true,
            shippedAt: new Date().toISOString(),
            estimatedDelivery: estDelivery.toISOString().split('T')[0],
            history: [
              {
                status: 'Air Waybill Assigned',
                location: 'REDMODE B2C Hub, Meerut (250002)',
                timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                note: `Assigned courier partner ${courierName} with AWB ${awbNumber}`,
              },
            ],
          },
        };
        persistOrderUpdate(updated);
        return updated;
      })
    );

    return {
      success: true,
      message: `Order successfully booked with ${courierName} (AWB: ${awbNumber})`,
    };
  };

  const updateOrderPackageSpecs = (
    orderId: string,
    specs: {
      final_package_weight?: number;
      final_package_length?: number;
      final_package_width?: number;
      final_package_height?: number;
      estimated_shipping_cost?: number;
      selected_courier_id?: number | string;
      selected_courier_name?: string;
    }
  ) => {
    setOrders((prev) =>
      prev.map((o) => {
        if (o.id !== orderId) return o;
        const updated = { ...o, ...specs };
        persistOrderUpdate(updated);
        return updated;
      })
    );
  };

  // Download Individual Printable Label
  const downloadOrderLabel = (awb: string) => {
    if (!awb) return;
    window.open(`/api/shipping/label/${encodeURIComponent(awb)}`, '_blank');
  };

  // Bulk Download Labels
  const downloadBulkLabels = async (awbNumbers: string[]): Promise<{ success: boolean; message?: string }> => {
    const validAwbs = awbNumbers.filter(Boolean);
    if (validAwbs.length === 0) {
      return { success: false, message: 'No booked orders with valid AWBs selected.' };
    }

    try {
      // Generate clean printable bulk manifest sheet
      const printWindow = window.open('', '_blank');
      if (printWindow) {
        const rows = validAwbs
          .map(
            (awb, idx) => `
            <tr>
              <td style="padding: 8px; border: 1px solid #cbd5e1;">${idx + 1}</td>
              <td style="padding: 8px; border: 1px solid #cbd5e1; font-family: monospace; font-weight: bold;">${awb}</td>
              <td style="padding: 8px; border: 1px solid #cbd5e1;">REDMODE B2C Hub, Meerut (250002)</td>
              <td style="padding: 8px; border: 1px solid #cbd5e1;">Booked for Pickup</td>
            </tr>`
          )
          .join('');

        printWindow.document.write(`
          <!DOCTYPE html>
          <html>
          <head>
            <title>REDMODE Dispatch Manifest</title>
            <style>
              body { font-family: sans-serif; padding: 24px; color: #0f172a; }
              table { width: 100%; border-collapse: collapse; margin-top: 16px; font-size: 12px; }
              th { background: #f1f5f9; padding: 8px; border: 1px solid #cbd5e1; text-align: left; }
            </style>
          </head>
          <body>
            <h2>REDMODE COURIER DISPATCH MANIFEST</h2>
            <p>Date: ${new Date().toLocaleDateString('en-IN')} &bull; Total Consignments: ${validAwbs.length}</p>
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  <th>AWB Number</th>
                  <th>Origin Hub</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                ${rows}
              </tbody>
            </table>
            <script>window.print();</script>
          </body>
          </html>
        `);
        printWindow.document.close();
      }

      return { success: true };
    } catch (err: any) {
      console.error('Bulk label generation failed:', err);
      return { success: false, message: err.message || 'Failed to generate bulk manifest' };
    }
  };

  // Live Track Order (Queries real /api/delhivery/track/:awb endpoint first, falls back to recorded order history)
  const fetchLiveTracking = async (awb: string) => {
    try {
      const res = await fetch(`/api/delhivery/track/${encodeURIComponent(awb)}`);
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        return {
          success: true,
          data: {
            awb_number: awb,
            courier: data.courier || 'Delhivery Logistics',
            current_status: data.status || 'Manifested',
            scans: data.scans || [],
          },
        };
      }
    } catch {}

    const orderWithAwb = orders.find((o) => o.shipmozo?.awb === awb || o.awb_number === awb);
    if (orderWithAwb?.shipmozo?.history) {
      return {
        success: true,
        data: {
          awb_number: awb,
          courier: orderWithAwb.shipmozo.courier,
          current_status: orderWithAwb.shipmozo.status,
          scans: orderWithAwb.shipmozo.history,
        },
      };
    }
    return {
      success: false,
      data: {
        awb_number: awb,
        courier: 'Delhivery Logistics',
        current_status: 'Manifested',
        scans: [],
      },
    };
  };

  const updateSettings = (newSettings: StoreSettings) => {
    // Keep paymentGateways Razorpay entry in sync when razorpaySettings is updated via AdminSettingsView
    let finalSettings = newSettings;
    if (newSettings.razorpaySettings && Array.isArray(newSettings.paymentGateways)) {
      const rzp = newSettings.razorpaySettings;
      finalSettings = {
        ...newSettings,
        paymentGateways: newSettings.paymentGateways.map((g) =>
          g.provider === 'razorpay' && (g.id === newSettings.activePaymentGatewayId || g.id === 'razorpay_domestic')
            ? {
                ...g,
                enabled: rzp.enabled,
                apiKey: cleanIntegrationCredential(rzp.keyId) || g.apiKey,
                apiSecret: cleanIntegrationCredential(rzp.keySecret) || g.apiSecret,
                merchantName: rzp.merchantName || g.merchantName,
                themeColor: rzp.themeColor || g.themeColor,
                mode: rzp.mode || g.mode,
              }
            : g
        ),
      };
    }

    setSettings(finalSettings);
    try {
      localStorage.setItem('redmode_settings', JSON.stringify(finalSettings));
    } catch (e) {
      console.warn('Failed to save settings to localStorage:', e);
    }
    try {
      setDoc(doc(db, 'settings', 'store_settings'), sanitizeSettingsForPublicFirestore(finalSettings), { merge: true }).catch((err) => {
        console.debug('Firestore store_settings sync warning:', err);
      });
    } catch {}
    syncIntegrationsToServer(finalSettings);

    if (newSettings.adminProfile) {
      const profile = newSettings.adminProfile;
      setAdminUsers((prev) => {
        const superIndex = prev.findIndex((u) => u.role === 'Super Admin');
        if (superIndex >= 0) {
          const updated = [...prev];
          updated[superIndex] = {
            ...updated[superIndex],
            name: profile.name || updated[superIndex].name,
            email: profile.email || updated[superIndex].email,
            mobile: profile.mobile || updated[superIndex].mobile,
            avatar: profile.avatarUrl !== undefined ? profile.avatarUrl : updated[superIndex].avatar,
          };
          try {
            localStorage.setItem('redmode_admin_users', JSON.stringify(updated));
          } catch (err) {}
          return updated;
        }
        return prev;
      });

      setCurrentAdminUser((prev) => {
        if (prev.role === 'Super Admin') {
          const updated = {
            ...prev,
            name: profile.name || prev.name,
            email: profile.email || prev.email,
            mobile: profile.mobile || prev.mobile,
            avatar: profile.avatarUrl !== undefined ? profile.avatarUrl : prev.avatar,
          };
          try {
            localStorage.setItem('redmode_current_admin_user', JSON.stringify(updated));
          } catch (err) {}
          return updated;
        }
        return prev;
      });
    }

    addAuditLog(
      `Updated store configuration & settings (${newSettings.storeName || 'REDMODE'})`,
      'Settings',
      'store_settings'
    );
  };

  const menuHighlights: MenuHighlightItem[] = useMemo(() => {
    const list = settings?.menuHighlights || [
      {
        id: 'highlight-festive',
        title: "NEW ARRIVALS • FESTIVE '26",
        badge: 'NEW',
        badgeColor: 'rose',
        targetType: 'tag',
        targetValue: 'new-arrivals',
        isEnabled: false,
        order: 1,
      },
      {
        id: 'highlight-bestsellers',
        title: 'BESTSELLERS',
        badge: 'HOT',
        badgeColor: 'dark',
        targetType: 'tag',
        targetValue: 'bestseller',
        isEnabled: false,
        order: 2,
      },
    ];
    return list.filter((item) => item.title.trim().toLowerCase() !== 'home');
  }, [settings?.menuHighlights]);

  const updateMenuHighlights = (newHighlights: MenuHighlightItem[]) => {
    updateSettings({
      ...settings,
      menuHighlights: newHighlights,
    });
  };

  const toggleMenuHighlight = (id: string) => {
    const updated = menuHighlights.map((item) =>
      item.id === id ? { ...item, isEnabled: !item.isEnabled } : item
    );
    updateMenuHighlights(updated);
  };

  const addMenuHighlight = (newItem: Omit<MenuHighlightItem, 'id'>) => {
    const id = `highlight-${Date.now()}`;
    const updated = [...menuHighlights, { ...newItem, id }];
    updateMenuHighlights(updated);
  };

  const deleteMenuHighlight = (id: string) => {
    const updated = menuHighlights.filter((item) => item.id !== id);
    updateMenuHighlights(updated);
  };

  const dismissAdminSessionExpired = useCallback(() => {
    setIsAdminSessionExpired(false);
    setAdminSessionExpiredReason(null);
    safeSessionRemove('redmode_admin_expired_pending');
  }, []);

  const clearLocalAdminSessionState = useCallback(() => {
    clearAdminSessionToken();
    setIsAdminAuthenticated(false);
    setAdminSessionWarningSeconds(null);
    setAdminConnectionError(null);
    safeSessionRemove('redmode_admin_auth');
    safeSessionRemove(ADMIN_LAST_ACTIVITY_KEY);
    safeLocalRemove('redmode_admin_trusted');
    safeLocalRemove(ADMIN_SESSION_HINT_KEY);
    safeLocalRemove('redmode_current_admin_user');
    safeLocalRemove(ADMIN_LAST_ACTIVITY_KEY);
    const superAdmin =
      adminUsers.find((u) => u.role === 'Super Admin') || INITIAL_ADMIN_USERS[0];
    setCurrentAdminUser(superAdmin);
  }, [adminUsers, ADMIN_LAST_ACTIVITY_KEY, ADMIN_SESSION_HINT_KEY]);

  const expireAdminSession = useCallback(
    (
      reason: AdminSessionExpiredReason = 'inactivity',
      notifyServerLogout = false
    ) => {
      // Only notify /api/admin/logout when client-side inactivity elapsed and server needs revocation.
      // Never call /api/admin/logout on passive 401/storage events so we don't wipe another valid session.
      if (notifyServerLogout) {
        fetch('/api/admin/logout', {
          method: 'POST',
          headers: buildAdminAuthHeaders(false),
          credentials: 'include',
        }).catch(() => {});
      }

      clearLocalAdminSessionState();
      setAdminSessionExpiredReason(reason);
      setIsAdminSessionExpired(true);
    },
    [clearLocalAdminSessionState]
  );

  const hydrateAdminStaffAndIntegrations = useCallback(
    (role?: string) => {
      adminFetch('/api/admin/integrations-config', { method: 'GET' })
        .then(async (r) => {
          if (!r.ok) return null;
          const txt = await r.text();
          if (!txt || !txt.trim().startsWith('{')) return null;
          return JSON.parse(txt);
        })
        .then((data) => {
          if (data?.success && data.config) {
            setSettings((prev) => {
              const merged = mergeIntegrationSettingsPreservingSecrets(prev, data.config);
              safeLocalSet('redmode_settings', JSON.stringify(merged));
              return merged;
            });
          }
        })
        .catch(() => {});

      if (role === 'Super Admin') {
        adminFetch('/api/admin/staff-users', { method: 'GET' })
          .then((sr) => (sr.ok ? sr.json() : null))
          .then((sData) => {
            if (sData?.success && Array.isArray(sData.staffUsers)) {
              setAdminUsers((prev) => {
                const superAdmins = prev.filter((u) => u.role === 'Super Admin');
                const superList = superAdmins.length > 0 ? superAdmins : [INITIAL_ADMIN_USERS[0]];
                const merged = [...superList, ...sData.staffUsers];
                safeLocalSet('redmode_admin_users', JSON.stringify(merged));
                return merged;
              });
            }
          })
          .catch(() => {});
      }
    },
    []
  );

  // Authoritative backend session bootstrap (runs on mount / page refresh / browser restart / manual retry)
  const runAdminSessionBootstrap = useCallback(async () => {
    const hadSessionHint =
      safeSessionGet('redmode_admin_auth') === 'true' ||
      safeLocalGet('redmode_admin_trusted') === 'true' ||
      safeLocalGet(ADMIN_SESSION_HINT_KEY) === 'true';

    setIsAdminAuthChecking(true);
    setAdminConnectionError(null);

    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // Passive verify first so we don't mistakenly reset inactivity if already expired while browser was closed
      let res = await verifyAdminSession();

      // If authenticated via cookie without a recent rotation (e.g. fresh reload/restart),
      // rotate refresh token & mark user active now that the admin explicitly opened the app
      if (res.status === 'authenticated') {
        const refreshed = await refreshAdminSession({ active: true });
        if (refreshed.status === 'authenticated') {
          res = refreshed;
        } else if (refreshed.status === 'unauthorized') {
          res = refreshed;
        }
        // If refresh hit transient network error right after verify succeeded, keep verified session!
      }

      if (res.status === 'authenticated' && res.user) {
        const authenticatedUser: AdminUser = {
          ...res.user,
          status: res.user.status || 'active',
        };
        setCurrentAdminUser(authenticatedUser);
        setAdminSessionMeta(res.session || null);
        setAdminSessionWarningSeconds(null);
        setIsAdminSessionExpired(false);
        setAdminSessionExpiredReason(null);
        setAdminConnectionError(null);
        setIsAdminAuthenticated(true);
        setIsAdminAuthChecking(false);

        const nowStr = String(res.session?.lastActivityAt || Date.now());
        safeLocalSet('redmode_current_admin_user', JSON.stringify(authenticatedUser));
        safeSessionSet('redmode_admin_auth', 'true');
        safeSessionSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
        safeLocalSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
        safeLocalSet(ADMIN_SESSION_HINT_KEY, 'true');
        if (res.session?.keepSignedIn) {
          safeLocalSet('redmode_admin_trusted', 'true');
        } else {
          safeLocalRemove('redmode_admin_trusted');
        }

        hydrateAdminStaffAndIntegrations(authenticatedUser.role);
        return;
      }

      if (res.status === 'unauthorized') {
        clearLocalAdminSessionState();
        setIsAdminAuthChecking(false);
        // Only show "Session Expired" modal if user actually had an active/prior session on this browser
        if (
          hadSessionHint &&
          res.reason &&
          (res.reason === 'inactivity' ||
            res.reason === 'absolute_expired' ||
            res.reason === 'revoked_other_device' ||
            res.reason === 'account_disabled')
        ) {
          setAdminSessionExpiredReason(res.reason);
          setIsAdminSessionExpired(true);
        }
        return;
      }

      // Transient network error / 5xx during server restart: retry with backoff before giving up
      if (attempt < maxAttempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
      }
    }

    // All retries hit temporary network failure: NEVER destroy a valid session or show fake Session Expired!
    setIsAdminAuthChecking(false);
    if (hadSessionHint) {
      setAdminConnectionError(
        'Temporarily unable to reach the admin server. Your session has not been cleared.'
      );
    }
  }, [
    ADMIN_LAST_ACTIVITY_KEY,
    ADMIN_SESSION_HINT_KEY,
    clearLocalAdminSessionState,
    hydrateAdminStaffAndIntegrations,
  ]);

  const retryAdminSessionCheck = useCallback(async () => {
    await runAdminSessionBootstrap();
  }, [runAdminSessionBootstrap]);

  // Run authoritative session check once on app startup (restores persistent & active sessions cleanly)
  const hasBootstrappedAdminRef = useRef(false);
  useEffect(() => {
    if (hasBootstrappedAdminRef.current) return;
    hasBootstrappedAdminRef.current = true;
    const hasHint =
      safeSessionGet('redmode_admin_auth') === 'true' ||
      safeLocalGet('redmode_admin_trusted') === 'true' ||
      safeLocalGet(ADMIN_SESSION_HINT_KEY) === 'true';
    if (initialNav.view === 'admin' || hasHint) {
      void runAdminSessionBootstrap();
    } else {
      setIsAdminAuthChecking(false);
    }
  }, [initialNav.view, ADMIN_SESSION_HINT_KEY, runAdminSessionBootstrap]);

  // Also check server HttpOnly refresh cookie once whenever navigating into /admin while unauthenticated
  const hasCheckedAdminViewRef = useRef(initialNav.view === 'admin');
  useEffect(() => {
    if (activeView !== 'admin') {
      hasCheckedAdminViewRef.current = false;
      return;
    }
    if (
      !hasCheckedAdminViewRef.current &&
      !isAdminAuthenticated &&
      !isAdminAuthChecking &&
      !isAdminSessionExpired
    ) {
      hasCheckedAdminViewRef.current = true;
      void runAdminSessionBootstrap();
    }
  }, [
    activeView,
    isAdminAuthenticated,
    isAdminAuthChecking,
    isAdminSessionExpired,
    runAdminSessionBootstrap,
  ]);

  // Continue Session button handler (explicitly confirms with backend and extends sliding inactivity window)
  const continueAdminSession = useCallback(async (): Promise<boolean> => {
    const res = await refreshAdminSession({ active: true });
    if (res.status === 'authenticated') {
      if (res.session) {
        setAdminSessionMeta(res.session);
      }
      const nowStr = String(Date.now());
      safeSessionSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
      safeLocalSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
      setAdminSessionWarningSeconds(null);
      setAdminConnectionError(null);
      return true;
    }
    if (res.status === 'unauthorized') {
      expireAdminSession(res.reason || 'token_invalidated', false);
      return false;
    }
    // Temporary network error: don't force logout
    setAdminConnectionError('Temporary network interruption while extending session.');
    return false;
  }, [ADMIN_LAST_ACTIVITY_KEY, expireAdminSession]);

  // Cross-tab Remember Username sync (even while logged out on AdminLoginGate)
  useEffect(() => {
    const unsubscribe = subscribeAdminAuthChannel((evt) => {
      if (evt.type === 'remember_username') {
        setAdminSavedCredentials(evt.preference);
      }
    });
    return unsubscribe;
  }, []);

  // Active Admin Session Engine: Dynamic Timeout Policy, Proactive Refresh, Pre-Expiry Warning & Multi-Tab Sync
  const adminSessionMetaRef = useRef<AdminSessionMeta | null>(adminSessionMeta);
  useEffect(() => {
    adminSessionMetaRef.current = adminSessionMeta;
  }, [adminSessionMeta]);

  useEffect(() => {
    if (!isAdminAuthenticated) {
      setAdminSessionWarningSeconds(null);
      return;
    }

    let lastUserActivityMs = Date.now();
    let lastBroadcastActivityMs = Date.now();
    let lastServerSyncMs = Date.now();
    let checkingExpiry = false;

    const readLastActivity = (): number => {
      const localVal = Number(safeLocalGet(ADMIN_LAST_ACTIVITY_KEY) || 0);
      const sessVal = Number(safeSessionGet(ADMIN_LAST_ACTIVITY_KEY) || 0);
      return Math.max(lastUserActivityMs, isNaN(localVal) ? 0 : localVal, isNaN(sessVal) ? 0 : sessVal);
    };

    const writeLastActivity = (ts: number, broadcast = true) => {
      lastUserActivityMs = Math.max(lastUserActivityMs, ts);
      const str = String(lastUserActivityMs);
      safeSessionSet(ADMIN_LAST_ACTIVITY_KEY, str);
      safeLocalSet(ADMIN_LAST_ACTIVITY_KEY, str);
      if (broadcast && ts - lastBroadcastActivityMs >= 10_000) {
        lastBroadcastActivityMs = ts;
        broadcastAdminAuthEvent({ type: 'activity', timestamp: lastUserActivityMs });
      }
    };

    writeLastActivity(Date.now(), false);

    const getEffectiveTimeouts = () => {
      const meta = adminSessionMetaRef.current;
      const inactivityTimeoutMs = meta?.inactivityTimeoutMs || DEFAULT_NORMAL_INACTIVITY_MS;
      const absoluteExpiresAt = meta?.absoluteExpiresAt || Date.now() + 8 * 60 * 60 * 1000;
      const accessTokenExpiresAt = meta?.accessTokenExpiresAt || Date.now() + 15 * 60 * 1000;
      const warningWindowMs = meta?.warningWindowMs || Math.min(2 * 60 * 1000, Math.floor(inactivityTimeoutMs / 3));
      return { inactivityTimeoutMs, absoluteExpiresAt, accessTokenExpiresAt, warningWindowMs };
    };

    const handleUserActivity = () => {
      const now = Date.now();
      if (now - lastUserActivityMs >= 5000) {
        writeLastActivity(now, true);
        // Clear warning banner automatically if user actively interacted and still within absolute lifetime
        const { absoluteExpiresAt, warningWindowMs } = getEffectiveTimeouts();
        if (absoluteExpiresAt - now > warningWindowMs) {
          setAdminSessionWarningSeconds((prev) => (prev !== null ? null : prev));
        }
      }
    };

    const performProactiveRefresh = async (active: boolean) => {
      const res = await refreshAdminSession({ active });
      if (res.status === 'authenticated') {
        lastServerSyncMs = Date.now();
        if (res.session) {
          setAdminSessionMeta(res.session);
        }
        setAdminConnectionError(null);
      } else if (res.status === 'unauthorized') {
        expireAdminSession(res.reason || 'token_invalidated', false);
      }
      // On network_error: stay logged in gracefully; retry on next cycle
    };

    const performPassiveVerify = async () => {
      const res = await verifyAdminSession();
      if (res.status === 'authenticated') {
        lastServerSyncMs = Date.now();
        if (res.session) {
          setAdminSessionMeta(res.session);
        }
        setAdminConnectionError(null);
      } else if (res.status === 'unauthorized') {
        expireAdminSession(res.reason || 'token_invalidated', false);
      }
      // On network_error: do not disrupt active session
    };

    // Unified heartbeat (runs every 15s; switches to 1s countdown when warning modal is visible)
    const tickSessionHealth = async () => {
      if (checkingExpiry) return;
      const now = Date.now();
      const { inactivityTimeoutMs, absoluteExpiresAt, accessTokenExpiresAt, warningWindowMs } =
        getEffectiveTimeouts();
      const latestActivity = readLastActivity();
      const inactivityRemaining = latestActivity + inactivityTimeoutMs - now;
      const absoluteRemaining = absoluteExpiresAt - now;
      const effectiveRemaining = Math.min(inactivityRemaining, absoluteRemaining);

      // 1. Check if truly expired
      if (effectiveRemaining <= 0) {
        checkingExpiry = true;
        try {
          const serverCheck = await verifyAdminSession();
          if (serverCheck.status === 'authenticated' && serverCheck.session) {
            // Another tab or server activity kept session alive! Sync state instead of false logout.
            setAdminSessionMeta(serverCheck.session);
            writeLastActivity(serverCheck.session.lastActivityAt, false);
            setAdminSessionWarningSeconds(null);
            return;
          }
          if (serverCheck.status === 'unauthorized') {
            expireAdminSession(serverCheck.reason || (absoluteRemaining <= 0 ? 'absolute_expired' : 'inactivity'), false);
            return;
          }
          // Even if offline, if client inactivity strictly elapsed, expire locally cleanly
          expireAdminSession(absoluteRemaining <= 0 ? 'absolute_expired' : 'inactivity', true);
        } finally {
          checkingExpiry = false;
        }
        return;
      }

      // 2. Pre-expiry warning window
      if (effectiveRemaining <= warningWindowMs) {
        setAdminSessionWarningSeconds(Math.ceil(effectiveRemaining / 1000));
      } else {
        setAdminSessionWarningSeconds((prev) => (prev !== null ? null : prev));
      }

      // 3. Proactive access token refresh while user is active (refreshes ~3 min before 15m access token expires)
      const userRecentlyActive = now - latestActivity < Math.min(inactivityTimeoutMs, 10 * 60 * 1000);
      const accessTokenNearExpiry = accessTokenExpiresAt - now <= 3 * 60 * 1000;
      if (userRecentlyActive && accessTokenNearExpiry && now - lastServerSyncMs >= 30_000) {
        lastServerSyncMs = now;
        void performProactiveRefresh(true);
      } else if (now - lastServerSyncMs >= 180_000) {
        // Periodic passive check (every 3 min) to detect remote revocation without resetting inactivity timer
        lastServerSyncMs = now;
        void performPassiveVerify();
      }
    };

    const intervalId = setInterval(() => {
      void tickSessionHealth();
    }, 10000);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void tickSessionHealth();
        const { accessTokenExpiresAt } = getEffectiveTimeouts();
        if (accessTokenExpiresAt - Date.now() <= 2 * 60 * 1000) {
          void performProactiveRefresh(true);
        } else {
          void performPassiveVerify();
        }
      }
    };

    // Multi-tab coordination via BroadcastChannel + dedicated logout signal (NEVER triggered by redmode_admin_trusted!)
    const unsubscribeChannel = subscribeAdminAuthChannel((evt) => {
      if (evt.type === 'activity' && evt.timestamp) {
        lastUserActivityMs = Math.max(lastUserActivityMs, evt.timestamp);
        setAdminSessionWarningSeconds(null);
      } else if (evt.type === 'session_refreshed' && evt.session) {
        setAdminSessionMeta(evt.session);
        if (evt.lastActivityAt) {
          lastUserActivityMs = Math.max(lastUserActivityMs, evt.lastActivityAt);
        }
        setAdminSessionWarningSeconds(null);
      } else if (evt.type === 'logout') {
        clearLocalAdminSessionState();
        if (evt.reason && evt.reason !== 'manual') {
          setAdminSessionExpiredReason(evt.reason);
          setIsAdminSessionExpired(true);
        }
      }
    });

    const handleStorageSync = (e: StorageEvent) => {
      if (e.key === ADMIN_LOGOUT_SIGNAL_KEY && e.newValue) {
        clearLocalAdminSessionState();
      } else if (e.key === ADMIN_LAST_ACTIVITY_KEY && e.newValue) {
        const ts = Number(e.newValue);
        if (!isNaN(ts) && ts > lastUserActivityMs) {
          lastUserActivityMs = ts;
        }
      }
    };

    const activityEvents: (keyof WindowEventMap)[] = [
      'mousemove',
      'mousedown',
      'keydown',
      'touchstart',
      'scroll',
      'click',
    ];
    activityEvents.forEach((evt) =>
      window.addEventListener(evt, handleUserActivity, { passive: true })
    );
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('storage', handleStorageSync);

    return () => {
      clearInterval(intervalId);
      unsubscribeChannel();
      activityEvents.forEach((evt) =>
        window.removeEventListener(evt, handleUserActivity)
      );
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('storage', handleStorageSync);
    };
  }, [
    isAdminAuthenticated,
    expireAdminSession,
    clearLocalAdminSessionState,
    DEFAULT_NORMAL_INACTIVITY_MS,
    ADMIN_LAST_ACTIVITY_KEY,
    ADMIN_LOGOUT_SIGNAL_KEY,
  ]);

  // Smooth 1-second visual countdown while the pre-expiry warning modal is open
  useEffect(() => {
    if (adminSessionWarningSeconds === null || adminSessionWarningSeconds <= 0) return;
    const timer = setInterval(() => {
      setAdminSessionWarningSeconds((prev) => (prev !== null && prev > 1 ? prev - 1 : prev));
    }, 1000);
    return () => clearInterval(timer);
  }, [adminSessionWarningSeconds !== null]);

  // First-Run Super Admin Initial Password Setup (Atomically locks once claimed on server)
  const setupInitialAdminPassword = async (
    passwordInput: string,
    confirmPasswordInput: string,
    trustDevice = true
  ): Promise<{ success: boolean; message: string }> => {
    try {
      const res = await fetch('/api/admin/setup-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
        body: JSON.stringify({
          password: passwordInput,
          confirmPassword: confirmPasswordInput,
          trustDevice,
          keepSignedIn: trustDevice,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        return {
          success: false,
          message: data?.message || 'Unable to set initial Super Admin password.',
        };
      }
      if (data.token) {
        setAdminSessionToken(String(data.token));
      }
      if (data.session) {
        setAdminSessionMeta(data.session);
      }
      const authenticatedUser: AdminUser = data.user || INITIAL_ADMIN_USERS[0];
      setCurrentAdminUser(authenticatedUser);
      const nowStr = String(Date.now());
      safeLocalSet('redmode_current_admin_user', JSON.stringify(authenticatedUser));
      safeSessionSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
      safeLocalSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
      safeSessionRemove('redmode_admin_expired_pending');
      safeSessionSet('redmode_admin_auth', 'true');
      safeLocalSet(ADMIN_SESSION_HINT_KEY, 'true');
      if (trustDevice) {
        safeLocalSet('redmode_admin_trusted', 'true');
      } else {
        safeLocalRemove('redmode_admin_trusted');
      }
      setIsAdminSessionExpired(false);
      setAdminSessionExpiredReason(null);
      setAdminSessionWarningSeconds(null);
      setAdminConnectionError(null);
      setIsAdminAuthChecking(false);
      setIsAdminAuthenticated(true);
      hydrateAdminStaffAndIntegrations(authenticatedUser.role);
      return {
        success: true,
        message: data.message || 'Super Admin password configured successfully.',
      };
    } catch {
      return {
        success: false,
        message: 'Unable to reach authentication server. Please try again.',
      };
    }
  };

  // Admin Authentication Actions (Short-Lived In-Memory Access Token + Server-Backed HttpOnly Refresh Cookie)
  const adminLogin = async (
    usernameInput: string,
    passwordInput: string,
    saveDevice: boolean,
    trustDevice: boolean
  ): Promise<{ success: boolean; message: string; needsInitialSetup?: boolean }> => {
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
        body: JSON.stringify({
          username: usernameInput,
          password: passwordInput,
          trustDevice,
          keepSignedIn: trustDevice,
        }),
      });
      const data = await res.json().catch(() => null);

      if (!res.ok || !data?.success) {
        return {
          success: false,
          needsInitialSetup: Boolean(data?.needsInitialSetup || res.status === 428),
          message: data?.message || 'Invalid username or password. Please verify your credentials and try again.',
        };
      }

      if (data.token) {
        setAdminSessionToken(String(data.token));
      }
      if (data.session) {
        setAdminSessionMeta(data.session);
      }

      const authenticatedUser: AdminUser = data.user || {
        ...(adminUsers.find((u) => u.role === 'Super Admin') || INITIAL_ADMIN_USERS[0]),
        lastLogin: new Date().toISOString(),
      };

      setCurrentAdminUser(authenticatedUser);
      safeLocalSet('redmode_current_admin_user', JSON.stringify(authenticatedUser));

      if (authenticatedUser.role !== 'Super Admin') {
        const updatedList = adminUsers.map((u) => (u.id === authenticatedUser.id ? authenticatedUser : u));
        setAdminUsers(updatedList);
        const safeForStorage = updatedList.map(({ password: _p, ...rest }) => rest);
        safeLocalSet('redmode_admin_users', JSON.stringify(safeForStorage));
      }

      const nowStr = String(Date.now());
      safeSessionSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
      safeLocalSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
      safeSessionRemove('redmode_admin_expired_pending');
      safeSessionSet('redmode_admin_auth', 'true');
      safeLocalSet(ADMIN_SESSION_HINT_KEY, 'true');

      if (trustDevice) {
        safeLocalSet('redmode_admin_trusted', 'true');
      } else {
        safeLocalRemove('redmode_admin_trusted');
      }

      // Device-specific Remember Username preference (strictly username only; never password or tokens)
      setRememberedAdminUsername(usernameInput, saveDevice);

      setIsAdminSessionExpired(false);
      setAdminSessionExpiredReason(null);
      setAdminSessionWarningSeconds(null);
      setAdminConnectionError(null);
      setIsAdminAuthChecking(false);
      setIsAdminAuthenticated(true);
      hydrateAdminStaffAndIntegrations(authenticatedUser.role);

      return {
        success: true,
        message: data.message || 'Admin authenticated successfully',
      };
    } catch {
      return {
        success: false,
        message: 'Unable to reach authentication server. Please check your connection and try again.',
      };
    }
  };

  const adminGoogleLogin = async (email?: string, idToken?: string) => {
    try {
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
        body: JSON.stringify({
          googleEmail: email,
          googleIdToken: idToken,
          trustDevice: true,
          keepSignedIn: true,
        }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        if (data.token) {
          setAdminSessionToken(String(data.token));
        }
        if (data.session) {
          setAdminSessionMeta(data.session);
        }
        if (data.user) {
          setCurrentAdminUser(data.user);
          safeLocalSet('redmode_current_admin_user', JSON.stringify(data.user));
        }
        const nowStr = String(Date.now());
        safeSessionSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
        safeLocalSet(ADMIN_LAST_ACTIVITY_KEY, nowStr);
        safeSessionRemove('redmode_admin_expired_pending');
        safeSessionSet('redmode_admin_auth', 'true');
        safeLocalSet(ADMIN_SESSION_HINT_KEY, 'true');
        safeLocalSet('redmode_admin_trusted', 'true');
        setIsAdminSessionExpired(false);
        setAdminSessionExpiredReason(null);
        setAdminSessionWarningSeconds(null);
        setIsAdminAuthChecking(false);
        setIsAdminAuthenticated(true);
      }
    } catch (err) {
      console.error('Admin Google session exchange failed:', err);
    }
  };

  const adminLogout = () => {
    fetch('/api/admin/logout', {
      method: 'POST',
      headers: buildAdminAuthHeaders(false),
      credentials: 'include',
    }).catch(() => {});

    clearLocalAdminSessionState();
    setAdminSessionMeta(null);
    setIsAdminSessionExpired(false);
    setAdminSessionExpiredReason(null);
    safeSessionRemove('redmode_admin_expired_pending');

    // Notify other tabs in this browser of explicit sign-out
    broadcastAdminAuthEvent({ type: 'logout', reason: 'manual' });
    safeLocalSet(ADMIN_LOGOUT_SIGNAL_KEY, String(Date.now()));
    safeLocalRemove(ADMIN_LOGOUT_SIGNAL_KEY);

    setActiveView('home');
  };

  const updateAdminPassword = (_newPassword: string) => {
    // Password is stored and verified exclusively on the backend (/api/admin/change-password).
    setSettings((prev) => {
      const updated = { ...prev };
      delete (updated as any).adminPassword;
      safeLocalSet('redmode_settings', JSON.stringify(updated));
      return updated;
    });
  };



  return (
    <StoreContext.Provider
      value={{
        activeView,
        setActiveView,
        selectedProductId,
        setSelectedProductId,
        selectedProductColor,
        setSelectedProductColor,
        openProductDetail,
        selectedBlogId,
        setSelectedBlogId,
        adminTab,
        setAdminTab,
        selectedCategorySlug,
        setSelectedCategorySlug,
        selectedSubcategorySlug,
        setSelectedSubcategorySlug,
        subcategoriesShowcaseCategorySlug,
        setSubcategoriesShowcaseCategorySlug,
        goBack,
        searchQuery,
        setSearchQuery,
        products,
        categories,
        banners,
        blogs,
        orders,
        settings,
        contactMessages,
        cart,
        wishlist,
        isCartOpen,
        setIsCartOpen,
        lastAddedItem,
        setLastAddedItem,
        cartDrawerView,
        setCartDrawerView,
        isSearchOpen,
        setIsSearchOpen,
        isLoginOpen,
        setIsLoginOpen,
        addToCart,
        removeFromCart,
        updateCartQuantity,
        clearCart,
        toggleWishlist,
        clearWishlist,
        cartSubtotal,
        autoDiscountAmount,
        isAutoDiscountApplied,
        appliedCoupon,
        couponDiscountAmount,
        applyCoupon,
        removeCoupon,
        cartGstAmount,
        deliveryFee,
        cartTotalAmount,
        lastConfirmedOrder,
        placeOrder,
        trackOrder,
        submitContactForm,
        submitStockNotification,
        inquiries: contactMessages || [],
        userProfile,
        loginUser,
        logoutUser,
        updateUserProfile,
        saveCustomerAddress,
        deleteCustomerAddress,
        cancelCustomerOrder,
        updateCustomerOrderBeforeDispatch,
        submitCustomerReturnRequest,
        markReviewHelpful,
        addProduct,
        updateProduct,
        deleteProduct,
        togglePublishProduct,
        addCategory,
        updateCategory,
        deleteCategory,
        reorderCategories,
        syncCategoriesToCloud,
        addSubcategory,
        deleteSubcategory,
        addSubSubcategory,
        deleteSubSubcategory,
        addBanner,
        updateBanner,
        deleteBanner,
        addBlog,
        updateBlog,
        deleteBlog,
        // Coupons
        coupons,
        addCoupon,
        updateCoupon,
        deleteCoupon,
        toggleCouponActive,
        updateOrderStatus,
        updateOrderPaymentStatus,
        updateCodVerificationStatus,
        confirmCustomerOrder,
        confirmOrderManually,
        confirmOrdersBulk,
        cancelOrderAtomically,
        generateShippingLabelAndMoveToRtd,
        generateShippingLabelsBulk,
        downloadBatchShippingLabels,
        updateOrderRtdStatus,
        runOrderLifecycleSync,
        runCourierTrackingSync,
        retryOrderWhatsApp,
        markOrderForFollowUp,
        refreshOrdersFromServer,
        generateDelhiveryAwbForConfirmedOrder,
        downloadShippingLabelForOrder,
        bulkAcceptOrdersToRTD,
        bulkCancelOrders,
        send23hReminder,
        triggerNightConfirmationNow,
        markLabelDownloaded,
        sendCustomerTrackingUpdate,
        sendDeliveredReviewRequest,
        updateOrderInternalNotes,
        updateProductStock,
        createShipmozoShipment,
        createDelhiveryShipment,
        updateDelhiverySettings,
        updateShippingChannels,
        updatePaymentGateways,
        updateWhatsAppSettings,
        updateSmsSettings,
        shipmozoConfigured,
        fetchAvailableCouriers,
        bookShipmozoOrder,
        updateOrderPackageSpecs,
        downloadOrderLabel,
        downloadBulkLabels,
        fetchLiveTracking,
        updateSettings,
        menuHighlights,
        updateMenuHighlights,
        toggleMenuHighlight,
        addMenuHighlight,
        deleteMenuHighlight,
        resolveMessage,
        incrementProductViews,
        // Admin Auth
        isAdminAuthenticated,
        isAdminAuthChecking,
        adminConnectionError,
        retryAdminSessionCheck,
        adminSessionMeta,
        adminSessionWarningSeconds,
        continueAdminSession,
        isAdminSessionExpired,
        adminSessionExpiredReason,
        dismissAdminSessionExpired,
        expireAdminSession,
        adminLogin,
        setupInitialAdminPassword,
        adminGoogleLogin,
        adminLogout,
        updateAdminPassword,
        adminSavedCredentials,
        setRememberedAdminUsername,
        // Enterprise REDMODE Operating System Extensions
        inventoryLogs,
        adjustProductStockWithReason,
        auditLogs,
        addAuditLog,
        returnsList,
        updateReturnStatus,
        adminUsers,
        currentAdminUser,
        switchAdminUser,
        addAdminUser,
        updateAdminUser,
        toggleAdminUserStatus,
        deleteAdminUser,
        customerNotes,
        updateCustomerNote,
        exportOrdersToCSV,
        // COD & Genuine RTO Rule Engine
        getCustomerCodEligibility,
        getCustomerPreviousRtoReason,
        markOrderAsRto,
        setCustomerCodOverride,
        codOverrides,
        // Customer Mobile OTP Authentication
        sendCustomerOtp,
        verifyCustomerOtp,
        // Geolocation & Multi-Currency Localization
        userCountry: geoData.countryName,
        userCountryCode: geoData.countryCode,
        currency: geoData.currency,
        currencySymbol: geoData.currencySymbol,
        isDomesticIndia: geoData.isDomesticIndia,
        isLoadingGeo,
        exchangeRate,
        setCurrency: setManualCurrency,
        setUserCountry: setManualCountry,
        formatPrice,
        convertPrice,
      }}
    >
      {children}
    </StoreContext.Provider>
  );
};

export const useStore = () => {
  const context = useContext(StoreContext);
  if (!context) {
    throw new Error('useStore must be used within a StoreProvider');
  }
  return context;
};
