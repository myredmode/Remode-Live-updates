import dns from 'node:dns/promises';
import net from 'node:net';
import crypto from 'node:crypto';
import { calculateOrderParcel } from '../src/utils/packaging.ts';
import { resolveOrderItemSku, resolveProductDesignLabel } from '../src/utils/skuGenerator.ts';

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>> 0;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = String(rawIp || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!ip) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (ip.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(ip.slice(7));
  }

  const family = net.isIP(ip);
  if (family === 4) {
    const val = ipv4ToInt(ip);
    if (val === null) return true;
    const inRange = (cidrBase: string, prefix: number) => {
      const baseInt = ipv4ToInt(cidrBase)!;
      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      return (val & mask) === (baseInt & mask);
    };
    return (
      inRange('0.0.0.0', 8) || // Current network
      inRange('10.0.0.0', 8) || // RFC1918
      inRange('100.64.0.0', 10) || // CGNAT
      inRange('127.0.0.0', 8) || // Loopback
      inRange('169.254.0.0', 16) || // Link-local & GCP/AWS metadata
      inRange('172.16.0.0', 12) || // RFC1918
      inRange('192.0.0.0', 24) || // IETF Protocol
      inRange('192.168.0.0', 16) || // RFC1918
      inRange('198.18.0.0', 15) || // Benchmarking
      inRange('224.0.0.0', 4) // Multicast & Reserved
    );
  }

  if (family === 6) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('ff')) {
      return true;
    }
    return false;
  }

  return true;
}

export async function assertSafeExternalHttpUrl(
  rawUrl: string,
  options?: { allowLocalTest?: boolean }
): Promise<URL> {
  const parsed = new URL(String(rawUrl || '').trim());
  const allowLocalTest = Boolean(options?.allowLocalTest);
  const host = parsed.hostname.toLowerCase();

  if (allowLocalTest && parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
    return parsed;
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS external endpoints are allowed.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials in URL are prohibited.');
  }
  if (
    host === 'localhost' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.internal') ||
    host.endsWith('.local')
  ) {
    throw new Error('Blocked internal or metadata hostname.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Blocked private or reserved destination IP.');
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error('Failed to resolve destination hostname.');
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`Destination hostname resolves to blocked IP (${rec.address}).`);
    }
  }
  return parsed;
}

const KNOWN_PLACEHOLDER_TOKEN_SHA256 = new Set([
  '3d4273266a63c5d3c62614f1d47c95b2abf1e2fa71a5a714e7177c00f7d73970',
  'fc1a7ec76a485ab8421a2ed3c0a27e51bb9226836c7d1686a9b7171a19932c0b',
]);

export function isKnownPlaceholderSecretHash(val?: string): boolean {
  if (!val || typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  const digest = crypto.createHash('sha256').update(trimmed).digest('hex');
  return KNOWN_PLACEHOLDER_TOKEN_SHA256.has(digest);
}

/**
 * Strips all private secrets, API tokens, webhook secrets, and admin credentials
 * before returning StoreSettings to unauthenticated storefront clients.
 */
export function sanitizeSettingsForPublicClient(settings: Record<string, any> | null | undefined): Record<string, any> {
  if (!settings || typeof settings !== 'object') return {};
  const copy: Record<string, any> = JSON.parse(JSON.stringify(settings));
  delete copy.adminPassword;
  delete copy.adminUsername;

  if (copy.razorpaySettings && typeof copy.razorpaySettings === 'object') {
    copy.razorpaySettings = {
      enabled: copy.razorpaySettings.enabled !== false,
      keyId: String(copy.razorpaySettings.keyId || ''),
      keySecret: '',
      merchantName: copy.razorpaySettings.merchantName || 'REDMODE',
      themeColor: copy.razorpaySettings.themeColor || '#111827',
      mode: copy.razorpaySettings.mode || 'live',
    };
  }

  if (Array.isArray(copy.paymentGateways)) {
    copy.paymentGateways = copy.paymentGateways.map((gw: any) => ({
      id: gw.id,
      name: gw.name,
      provider: gw.provider,
      enabled: gw.enabled !== false,
      isPrimary: Boolean(gw.isPrimary),
      targetMarket: gw.targetMarket || 'both',
      apiKey: gw.provider === 'razorpay' ? String(gw.apiKey || '') : '',
      apiSecret: '',
      webhookSecret: '',
      merchantName: gw.merchantName || 'REDMODE',
      currency: gw.currency || 'INR',
      mode: gw.mode || 'live',
      themeColor: gw.themeColor || '#111827',
    }));
  }

  if (copy.delhiverySettings && typeof copy.delhiverySettings === 'object') {
    copy.delhiverySettings = {
      enabled: copy.delhiverySettings.enabled !== false,
      apiToken: '',
      clientName: copy.delhiverySettings.clientName || 'Redmode',
      warehouseName: copy.delhiverySettings.warehouseName || 'REDMODE B2C',
      pickupPincode: copy.delhiverySettings.pickupPincode || '250002',
      environment: copy.delhiverySettings.environment || 'production',
    };
  }

  if (Array.isArray(copy.shippingChannels)) {
    copy.shippingChannels = copy.shippingChannels.map((ch: any) => ({
      id: ch.id,
      name: ch.name,
      provider: ch.provider,
      enabled: ch.enabled !== false,
      isPrimary: Boolean(ch.isPrimary),
      environment: ch.environment || 'production',
      warehouseName: ch.warehouseName || 'REDMODE B2C',
      pickupPincode: ch.pickupPincode || '250002',
      apiKey: '',
      apiSecret: '',
      webhookSecret: '',
    }));
  }

  if (copy.whatsappSettings && typeof copy.whatsappSettings === 'object') {
    copy.whatsappSettings = {
      enabled: copy.whatsappSettings.enabled !== false,
      orderConfirmationEnabled: copy.whatsappSettings.orderConfirmationEnabled !== false,
      confirmCodOrders: copy.whatsappSettings.confirmCodOrders !== false,
      confirmPrepaidOrders: copy.whatsappSettings.confirmPrepaidOrders !== false,
      phoneNumber: copy.whatsappSettings.phoneNumber || copy.whatsappNumber || '',
    };
  }

  if (copy.smsSettings && typeof copy.smsSettings === 'object') {
    copy.smsSettings = {
      enabled: copy.smsSettings.enabled !== false,
      activeProviderId: copy.smsSettings.activeProviderId,
      fallbackProviderId: copy.smsSettings.fallbackProviderId,
      otpExpiryMinutes: copy.smsSettings.otpExpiryMinutes || 10,
      gateways: [],
    };
  }

  return copy;
}

export function getActiveReservationMap(
  reservations: any[],
  nowMs = Date.now(),
  excludeReservationId?: string
): Map<string, number> {
  const heldMap = new Map<string, number>();
  for (const res of reservations || []) {
    if (!res || res.status !== 'active') continue;
    if (excludeReservationId && res.id === excludeReservationId) continue;
    if (typeof res.expiresAtMs === 'number' && res.expiresAtMs <= nowMs) continue;
    if (res.expiresAt && Date.parse(res.expiresAt) <= nowMs) continue;
    for (const item of res.items || []) {
      const pid = String(item.productId || '');
      const size = String(item.size || 'Free size');
      const color = String(item.color || '').toLowerCase();
      const qty = Math.max(1, Number(item.quantity || 1));
      const key = `${pid}::${size}::${color}`;
      heldMap.set(key, (heldMap.get(key) || 0) + qty);
      const pidSizeKey = `${pid}::${size}::*`;
      heldMap.set(pidSizeKey, (heldMap.get(pidSizeKey) || 0) + qty);
    }
  }
  return heldMap;
}

export function getAvailableStockForVariant(
  product: any,
  size: string,
  color?: string,
  heldMap?: Map<string, number>
): number {
  if (!product || typeof product !== 'object') return 0;
  const sizeKey = String(size || 'Free size');
  let rawStock = Number(product.stockBySize?.[sizeKey] ?? 0);

  if (color && Array.isArray(product.colorOptions) && product.colorOptions.length > 0) {
    const matched = product.colorOptions.find(
      (c: any) => String(c?.name || '').toLowerCase() === String(color).toLowerCase()
    );
    if (matched && matched.stockBySize && matched.stockBySize[sizeKey] !== undefined) {
      rawStock = Number(matched.stockBySize[sizeKey]);
    }
  }

  if (!heldMap) return Math.max(0, rawStock);
  const specificKey = `${product.id}::${sizeKey}::${String(color || '').toLowerCase()}`;
  const anyColorKey = `${product.id}::${sizeKey}::*`;
  const held = color ? (heldMap.get(specificKey) ?? 0) : (heldMap.get(anyColorKey) ?? 0);
  return Math.max(0, rawStock - held);
}

export interface ServerPricingInput {
  items: any[];
  couponCode?: string | null;
  paymentMode?: string;
  country?: string;
  products: any[];
  coupons: any[];
  storeSettings: Record<string, any>;
  reservations?: any[];
  excludeReservationId?: string;
  allowMissingCatalogInTest?: boolean;
}

export interface ServerPricingResult {
  valid: boolean;
  error?: string;
  statusCode?: number;
  normalizedItems: any[];
  subtotal: number;
  autoDiscountApplied: boolean;
  autoDiscountAmount: number;
  appliedCoupon: any | null;
  couponDiscountAmount: number;
  prepaidDiscount: number;
  codFeeApplied: number;
  discount: number;
  gst: number;
  deliveryCharge: number;
  total: number;
  parcel: {
    final_package_weight: number;
    final_package_length: number;
    final_package_width: number;
    final_package_height: number;
  };
}

export function computeServerOrderPricing(input: ServerPricingInput): ServerPricingResult {
  const {
    items,
    couponCode,
    paymentMode = 'COD',
    country = 'India',
    products,
    coupons,
    storeSettings,
    reservations = [],
    excludeReservationId,
    allowMissingCatalogInTest = false,
  } = input;

  if (!Array.isArray(items) || items.length === 0) {
    return {
      valid: false,
      error: 'Cart items are required.',
      statusCode: 400,
      normalizedItems: [],
      subtotal: 0,
      autoDiscountApplied: false,
      autoDiscountAmount: 0,
      appliedCoupon: null,
      couponDiscountAmount: 0,
      prepaidDiscount: 0,
      codFeeApplied: 0,
      discount: 0,
      gst: 0,
      deliveryCharge: 0,
      total: 0,
      parcel: {
        final_package_weight: 0.5,
        final_package_length: 28,
        final_package_width: 22,
        final_package_height: 4,
      },
    };
  }

  const heldMap = getActiveReservationMap(reservations, Date.now(), excludeReservationId);
  const normalizedItems: any[] = [];
  let subtotal = 0;

  for (const rawItem of items) {
    const productId = String(rawItem?.productId || '').trim();
    const qty = Math.floor(Number(rawItem?.quantity || 0));
    const sizeKey = String(rawItem?.size || 'Free size').trim() || 'Free size';
    const color = rawItem?.color ? String(rawItem.color).trim() : undefined;

    if (!productId || !Number.isFinite(qty) || qty <= 0 || qty > 50) {
      return {
        valid: false,
        error: 'Invalid product ID or item quantity (1-50 allowed).',
        statusCode: 400,
        normalizedItems: [],
        subtotal: 0,
        autoDiscountApplied: false,
        autoDiscountAmount: 0,
        appliedCoupon: null,
        couponDiscountAmount: 0,
        prepaidDiscount: 0,
        codFeeApplied: 0,
        discount: 0,
        gst: 0,
        deliveryCharge: 0,
        total: 0,
        parcel: calculateOrderParcel([], products),
      };
    }

    const catalogProd = products.find((p) => p && String(p.id) === productId);
    if (!catalogProd) {
      if (allowMissingCatalogInTest) {
        const unitPrice = Math.max(1, Number(rawItem?.price || 0));
        subtotal += unitPrice * qty;
        normalizedItems.push({
          ...rawItem,
          productId,
          size: sizeKey,
          color,
          quantity: qty,
          price: unitPrice,
        });
        continue;
      }
      return {
        valid: false,
        error: `Product "${rawItem?.name || productId}" is no longer available in the catalog.`,
        statusCode: 404,
        normalizedItems: [],
        subtotal: 0,
        autoDiscountApplied: false,
        autoDiscountAmount: 0,
        appliedCoupon: null,
        couponDiscountAmount: 0,
        prepaidDiscount: 0,
        codFeeApplied: 0,
        discount: 0,
        gst: 0,
        deliveryCharge: 0,
        total: 0,
        parcel: calculateOrderParcel([], products),
      };
    }

    const available = getAvailableStockForVariant(catalogProd, sizeKey, color, heldMap);
    if (!allowMissingCatalogInTest && available < qty) {
      return {
        valid: false,
        error:
          available <= 0
            ? `Sorry, "${catalogProd.name}" (Size: ${sizeKey}) is out of stock.`
            : `Only ${available} unit(s) of "${catalogProd.name}" (Size: ${sizeKey}) are available.`,
        statusCode: 409,
        normalizedItems: [],
        subtotal: 0,
        autoDiscountApplied: false,
        autoDiscountAmount: 0,
        appliedCoupon: null,
        couponDiscountAmount: 0,
        prepaidDiscount: 0,
        codFeeApplied: 0,
        discount: 0,
        gst: 0,
        deliveryCharge: 0,
        total: 0,
        parcel: calculateOrderParcel([], products),
      };
    }

    const authoritativePrice = Math.max(1, Number(catalogProd.price));
    let resolvedImage = catalogProd.mainImage || rawItem?.image || '';
    if (color && Array.isArray(catalogProd.colorOptions)) {
      const matchedColor = catalogProd.colorOptions.find(
        (c: any) => String(c?.name || '').toLowerCase() === color.toLowerCase()
      );
      if (matchedColor?.image) resolvedImage = matchedColor.image;
      else if (Array.isArray(matchedColor?.images) && matchedColor.images[0]) {
        resolvedImage = matchedColor.images[0];
      }
    }

    const resolvedSku = resolveOrderItemSku(catalogProd, sizeKey, color);
    const resolvedDesign = resolveProductDesignLabel(catalogProd);

    subtotal += authoritativePrice * qty;
    normalizedItems.push({
      productId: catalogProd.id,
      name: catalogProd.name,
      image: resolvedImage,
      size: sizeKey,
      color,
      ...(resolvedSku ? { sku: resolvedSku } : {}),
      ...(resolvedDesign ? { design: resolvedDesign } : {}),
      quantity: qty,
      price: authoritativePrice,
    });
  }

  const threshold = Number(storeSettings?.autoDiscountThreshold ?? 999);
  const autoPct = Number(storeSettings?.autoDiscountPercent ?? 10);
  const autoDiscountApplied = subtotal >= threshold && autoPct > 0;
  const autoDiscountAmount = autoDiscountApplied ? Math.round((subtotal * autoPct) / 100) : 0;

  let appliedCoupon: any | null = null;
  let couponDiscountAmount = 0;
  const cleanCode = String(couponCode || '').toUpperCase().trim();
  if (cleanCode) {
    const found = (coupons || []).find(
      (c: any) => c && String(c.code || '').toUpperCase().trim() === cleanCode && c.active !== false
    );
    if (found && subtotal >= Number(found.minOrderValue || 0)) {
      const nowMs = Date.now();
      const startOk = !found.startDate || isNaN(Date.parse(found.startDate)) || nowMs >= Date.parse(found.startDate);
      let expiryOk = true;
      if (found.expiryDate) {
        const endDate = new Date(found.expiryDate);
        endDate.setHours(23, 59, 59, 999);
        if (!isNaN(endDate.getTime()) && nowMs > endDate.getTime()) expiryOk = false;
      }
      const usageOk =
        !(typeof found.usageLimit === 'number' && found.usageLimit > 0 && Number(found.usedCount || 0) >= found.usageLimit);
      if (startOk && expiryOk && usageOk) {
        appliedCoupon = found;
        const announcementCode = String(storeSettings?.announcementBar?.couponCode || 'REDMODE10')
          .toUpperCase()
          .trim();
        if (!(cleanCode === announcementCode && autoDiscountApplied)) {
          let rawDisc = 0;
          if (found.discountType === 'PERCENTAGE') {
            rawDisc = Math.round((subtotal * Number(found.discountValue || 0)) / 100);
            if (typeof found.maxDiscount === 'number' && found.maxDiscount > 0) {
              rawDisc = Math.min(rawDisc, found.maxDiscount);
            }
          } else {
            rawDisc = Math.round(Number(found.discountValue || 0));
          }
          const maxAllowed = Math.max(0, subtotal - autoDiscountAmount);
          couponDiscountAmount = Math.min(Math.max(0, rawDisc), maxAllowed);
        }
      }
    }
  }

  const totalOrderDiscount = autoDiscountAmount + couponDiscountAmount;
  const taxableAmount = Math.max(0, subtotal - totalOrderDiscount);
  const gst = Math.round(taxableAmount * 0.05);
  const baseDeliveryFee = subtotal > 0 ? Math.max(0, Number(storeSettings?.shippingCharges ?? 0)) : 0;
  const cartTotalAmount = Math.max(0, taxableAmount + gst + baseDeliveryFee);

  const isInternational = Boolean(country && country.trim().toLowerCase() !== 'india');
  const safeMode = isInternational || String(paymentMode || '').toUpperCase() === 'PREPAID' ? 'Prepaid' : 'COD';
  const configuredPrepaidDiscount = !isInternational
    ? Math.max(0, Number(storeSettings?.prepaidDiscountAmount ?? 50))
    : 0;
  const configuredCodFee = !isInternational
    ? Math.max(0, Number(storeSettings?.codFee ?? storeSettings?.codCharges ?? 0))
    : 0;

  const prepaidDiscount =
    safeMode === 'Prepaid' ? Math.min(configuredPrepaidDiscount, Math.max(0, cartTotalAmount - 1)) : 0;
  const codFeeApplied = safeMode === 'COD' ? configuredCodFee : 0;
  const deliveryCharge = baseDeliveryFee + codFeeApplied;
  const total = Math.max(1, cartTotalAmount - prepaidDiscount + codFeeApplied);
  const parcel = calculateOrderParcel(normalizedItems, products);

  return {
    valid: true,
    normalizedItems,
    subtotal,
    autoDiscountApplied,
    autoDiscountAmount,
    appliedCoupon,
    couponDiscountAmount,
    prepaidDiscount,
    codFeeApplied,
    discount: totalOrderDiscount + prepaidDiscount,
    gst,
    deliveryCharge,
    total,
    parcel,
  };
}

export function deductOrderStockOnServer(
  products: any[],
  items: any[]
): { updatedProducts: any[]; touchedProductIds: string[] } {
  const touched = new Set<string>();
  const nowIso = new Date().toISOString();
  const updatedProducts = products.map((prod) => {
    const matching = items.filter((it) => String(it?.productId) === String(prod?.id));
    if (matching.length === 0) return prod;

    const nextStockBySize = { ...(prod.stockBySize || {}) };
    const nextColorOptions = Array.isArray(prod.colorOptions)
      ? prod.colorOptions.map((c: any) => ({ ...c, stockBySize: { ...(c?.stockBySize || {}) } }))
      : prod.colorOptions;
    let totalSold = 0;

    for (const it of matching) {
      const qty = Math.max(1, Number(it?.quantity || 1));
      const sizeKey = String(it?.size || 'Free size');
      nextStockBySize[sizeKey] = Math.max(0, Number(nextStockBySize[sizeKey] || 0) - qty);
      totalSold += qty;

      if (Array.isArray(nextColorOptions) && it?.color) {
        const vIdx = nextColorOptions.findIndex(
          (c: any) => String(c?.name || '').toLowerCase() === String(it.color).toLowerCase()
        );
        if (vIdx >= 0 && nextColorOptions[vIdx].stockBySize) {
          nextColorOptions[vIdx].stockBySize[sizeKey] = Math.max(
            0,
            Number(nextColorOptions[vIdx].stockBySize[sizeKey] || 0) - qty
          );
        }
      }
    }

    const remainingTotal = Object.values(nextStockBySize).reduce<number>(
      (sum, v) => sum + Math.max(0, Number(v || 0)),
      0
    );
    touched.add(String(prod.id));

    return {
      ...prod,
      stockBySize: nextStockBySize,
      colorOptions: nextColorOptions,
      inStock: remainingTotal > 0,
      salesCount: Number(prod.salesCount || 0) + totalSold,
      updatedAt: nowIso,
    };
  });

  return { updatedProducts, touchedProductIds: Array.from(touched) };
}

export function swapOrderVariantStockOnServer(
  products: any[],
  oldItems: any[],
  newItems: any[]
): { ok: boolean; error?: string; updatedProducts: any[]; touchedProductIds: string[] } {
  const working = products.map((p) => ({
    ...p,
    stockBySize: { ...(p.stockBySize || {}) },
    colorOptions: Array.isArray(p.colorOptions)
      ? p.colorOptions.map((c: any) => ({ ...c, stockBySize: { ...(c?.stockBySize || {}) } }))
      : p.colorOptions,
  }));
  const touched = new Set<string>();

  // 1. Restore old item variant stock
  for (const oldIt of oldItems) {
    const prod = working.find((p) => String(p.id) === String(oldIt.productId));
    if (!prod) continue;
    const qty = Math.max(1, Number(oldIt.quantity || 1));
    const sizeKey = String(oldIt.size || 'Free size');
    prod.stockBySize[sizeKey] = Number(prod.stockBySize[sizeKey] || 0) + qty;
    if (Array.isArray(prod.colorOptions) && oldIt.color) {
      const vIdx = prod.colorOptions.findIndex(
        (c: any) => String(c?.name || '').toLowerCase() === String(oldIt.color).toLowerCase()
      );
      if (vIdx >= 0) {
        prod.colorOptions[vIdx].stockBySize[sizeKey] =
          Number(prod.colorOptions[vIdx].stockBySize[sizeKey] || 0) + qty;
      }
    }
    touched.add(String(prod.id));
  }

  // 2. Verify & deduct new item variant stock
  for (const newIt of newItems) {
    const prod = working.find((p) => String(p.id) === String(newIt.productId));
    if (!prod) continue;
    const qty = Math.max(1, Number(newIt.quantity || 1));
    const sizeKey = String(newIt.size || 'Free size');
    let avail = Number(prod.stockBySize[sizeKey] || 0);
    if (Array.isArray(prod.colorOptions) && newIt.color) {
      const vIdx = prod.colorOptions.findIndex(
        (c: any) => String(c?.name || '').toLowerCase() === String(newIt.color).toLowerCase()
      );
      if (vIdx >= 0 && prod.colorOptions[vIdx].stockBySize?.[sizeKey] !== undefined) {
        avail = Number(prod.colorOptions[vIdx].stockBySize[sizeKey] || 0);
      }
    }
    if (avail < qty) {
      return {
        ok: false,
        error: `Requested variant "${newIt.name}" (${newIt.size}${newIt.color ? ` / ${newIt.color}` : ''}) does not have enough stock (${avail} left).`,
        updatedProducts: products,
        touchedProductIds: [],
      };
    }

    prod.stockBySize[sizeKey] = Math.max(0, Number(prod.stockBySize[sizeKey] || 0) - qty);
    if (Array.isArray(prod.colorOptions) && newIt.color) {
      const vIdx = prod.colorOptions.findIndex(
        (c: any) => String(c?.name || '').toLowerCase() === String(newIt.color).toLowerCase()
      );
      if (vIdx >= 0) {
        prod.colorOptions[vIdx].stockBySize[sizeKey] = Math.max(
          0,
          Number(prod.colorOptions[vIdx].stockBySize[sizeKey] || 0) - qty
        );
      }
    }
    const remainingTotal = Object.values(prod.stockBySize).reduce<number>(
      (sum, v) => sum + Math.max(0, Number(v || 0)),
      0
    );
    prod.inStock = remainingTotal > 0;
    prod.updatedAt = new Date().toISOString();
    touched.add(String(prod.id));
  }

  return { ok: true, updatedProducts: working, touchedProductIds: Array.from(touched) };
}

export function maskOrderForUnverifiedLookup(order: any): Record<string, any> {
  const c = order?.customer || {};
  const rawName = String(c.name || 'Customer').trim();
  const maskedName = rawName
    .split(/\s+/)
    .map((part) => (part.length <= 2 ? `${part[0] || '*'}*` : `${part[0]}${'*'.repeat(Math.min(4, part.length - 1))}`))
    .join(' ');
  const pin = String(c.pincode || '').trim();
  const maskedPin = pin.length >= 4 ? `****${pin.slice(-2)}` : '******';
  return {
    id: order.id,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    orderStatus: order.orderStatus,
    paymentMode: order.paymentMode,
    paymentStatus: order.paymentStatus,
    total: order.total,
    subtotal: order.subtotal,
    discount: order.discount,
    gst: order.gst,
    deliveryCharge: order.deliveryCharge,
    awb_number: order.awb_number || order.shipmozo?.awb || undefined,
    trackingNumber: order.trackingNumber || order.awb_number || undefined,
    courier_name: order.courier_name || order.selected_courier_name || 'Delhivery Logistics',
    shipment_status: order.shipment_status || order.shipmozo?.status || undefined,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    cancellationReason: order.cancellationReason,
    customerConfirmed: order.customerConfirmed,
    items: Array.isArray(order.items) ? order.items : [],
    activityLog: Array.isArray(order.activityLog) ? order.activityLog : [],
    maskedPii: true,
    customer: {
      name: maskedName,
      city: String(c.city || ''),
      state: String(c.state || ''),
      pincode: maskedPin,
      country: String(c.country || 'India'),
    },
  };
}
