import {
  ManufacturerDetails,
  Product,
  ProductAttributeItem,
  ProductFabricCare,
  StoreSettings,
} from '../types';

export const DEFAULT_MANUFACTURER_DETAILS: ManufacturerDetails = {
  companyName: 'RedMode',
  manufacturerName: 'RedMode',
  manufacturerAddress: '1807 Zakir Hussain Colony, Meerut, Uttar Pradesh, 250002, India',
  countryOfOrigin: 'India',
  commodity: 'Ethnic Apparel',
  netQuantity: '1 Unit',
  contactNumber: '7302797464',
  emailAddress: 'MyRedMode@gmail.com',
};

export function sanitizeManufacturerDetails(
  raw?: Partial<ManufacturerDetails> | null
): Partial<ManufacturerDetails> {
  if (!raw || typeof raw !== 'object') return {};
  const clean = (v?: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const t = v.trim();
    return t.length > 0 ? t : '';
  };
  return {
    ...(raw.companyName !== undefined ? { companyName: clean(raw.companyName) ?? '' } : {}),
    ...(raw.manufacturerName !== undefined ? { manufacturerName: clean(raw.manufacturerName) ?? '' } : {}),
    ...(raw.manufacturerAddress !== undefined ? { manufacturerAddress: clean(raw.manufacturerAddress) ?? '' } : {}),
    ...(raw.countryOfOrigin !== undefined ? { countryOfOrigin: clean(raw.countryOfOrigin) ?? '' } : {}),
    ...(raw.commodity !== undefined ? { commodity: clean(raw.commodity) ?? '' } : {}),
    ...(raw.netQuantity !== undefined ? { netQuantity: clean(raw.netQuantity) ?? '' } : {}),
    ...(raw.contactNumber !== undefined ? { contactNumber: clean(raw.contactNumber) ?? '' } : {}),
    ...(raw.emailAddress !== undefined ? { emailAddress: clean(raw.emailAddress) ?? '' } : {}),
  };
}

export function getGlobalManufacturerDefaults(
  settings?: Partial<StoreSettings> | null
): ManufacturerDetails {
  const saved = settings?.manufacturerDefaults;
  return {
    companyName:
      saved?.companyName !== undefined
        ? saved.companyName
        : DEFAULT_MANUFACTURER_DETAILS.companyName,
    manufacturerName:
      saved?.manufacturerName !== undefined
        ? saved.manufacturerName
        : DEFAULT_MANUFACTURER_DETAILS.manufacturerName,
    manufacturerAddress:
      saved?.manufacturerAddress !== undefined
        ? saved.manufacturerAddress
        : settings?.storeAddress || DEFAULT_MANUFACTURER_DETAILS.manufacturerAddress,
    countryOfOrigin:
      saved?.countryOfOrigin !== undefined
        ? saved.countryOfOrigin
        : DEFAULT_MANUFACTURER_DETAILS.countryOfOrigin,
    commodity:
      saved?.commodity !== undefined
        ? saved.commodity
        : DEFAULT_MANUFACTURER_DETAILS.commodity,
    netQuantity:
      saved?.netQuantity !== undefined
        ? saved.netQuantity
        : DEFAULT_MANUFACTURER_DETAILS.netQuantity,
    contactNumber:
      saved?.contactNumber !== undefined
        ? saved.contactNumber
        : DEFAULT_MANUFACTURER_DETAILS.contactNumber,
    emailAddress:
      saved?.emailAddress !== undefined
        ? saved.emailAddress
        : settings?.supportEmail || DEFAULT_MANUFACTURER_DETAILS.emailAddress,
  };
}

export function resolveManufacturerDetails(
  product?: Partial<Product> | null,
  settings?: Partial<StoreSettings> | null
): {
  details: ManufacturerDetails;
  isCustom: boolean;
} {
  const globalDefaults = getGlobalManufacturerDefaults(settings);
  const isCustom =
    product?.manufacturerDetailsMode === 'custom' &&
    Boolean(product?.manufacturerDetails && typeof product.manufacturerDetails === 'object');

  if (!isCustom) {
    return {
      details: {
        ...globalDefaults,
        ...(product?.countryOfOrigin && !settings?.manufacturerDefaults?.countryOfOrigin
          ? { countryOfOrigin: product.countryOfOrigin }
          : {}),
      },
      isCustom: false,
    };
  }

  const custom = product?.manufacturerDetails || {};
  return {
    details: {
      companyName:
        custom.companyName !== undefined ? custom.companyName : globalDefaults.companyName,
      manufacturerName:
        custom.manufacturerName !== undefined
          ? custom.manufacturerName
          : globalDefaults.manufacturerName,
      manufacturerAddress:
        custom.manufacturerAddress !== undefined
          ? custom.manufacturerAddress
          : globalDefaults.manufacturerAddress,
      countryOfOrigin:
        custom.countryOfOrigin !== undefined
          ? custom.countryOfOrigin
          : globalDefaults.countryOfOrigin,
      commodity: custom.commodity !== undefined ? custom.commodity : globalDefaults.commodity,
      netQuantity:
        custom.netQuantity !== undefined ? custom.netQuantity : globalDefaults.netQuantity,
      contactNumber:
        custom.contactNumber !== undefined ? custom.contactNumber : globalDefaults.contactNumber,
      emailAddress:
        custom.emailAddress !== undefined ? custom.emailAddress : globalDefaults.emailAddress,
    },
    isCustom: true,
  };
}

export function normalizeProductAttributes(
  product?: Partial<Product> | null,
  activeColor?: string | null
): ProductAttributeItem[] {
  if (!product) return [];

  if (Array.isArray(product.productAttributes) && product.productAttributes.length > 0) {
    return product.productAttributes
      .map((item) => ({
        label: String(item?.label || '').trim(),
        value: String(item?.value || '').trim(),
      }))
      .filter((item) => item.label.length > 0 && item.value.length > 0);
  }

  // Backward-compatible mapping from verified existing fields only (never invent values)
  const fallback: ProductAttributeItem[] = [];
  const effectiveColor = (activeColor || product.color || '').trim();
  if (effectiveColor) fallback.push({ label: 'Colour', value: effectiveColor });
  if (product.pattern?.trim()) fallback.push({ label: 'Pattern', value: product.pattern.trim() });
  if (product.fit?.trim()) fallback.push({ label: 'Fit', value: product.fit.trim() });
  if (product.occasion?.trim()) fallback.push({ label: 'Occasion', value: product.occasion.trim() });
  if (product.kurtiType?.trim() || product.typeStyle?.trim()) {
    fallback.push({ label: 'Style', value: (product.kurtiType || product.typeStyle || '').trim() });
  }
  return fallback;
}

export function normalizeFabricCare(product?: Partial<Product> | null): ProductFabricCare {
  if (!product) return {};
  const fc = product.fabricCare || {};
  return {
    fabricType: (fc.fabricType || product.material || product.fabric || '').trim(),
    fabricComposition: (fc.fabricComposition || '').trim(),
    fabricFeel: (fc.fabricFeel || '').trim(),
    washCare: (fc.washCare || '').trim(),
    ironingInstructions: (fc.ironingInstructions || '').trim(),
    additionalCare: (fc.additionalCare || '').trim(),
  };
}

export function getSuggestedAttributeLabels(category?: string): string[] {
  const cat = (category || '').toLowerCase();
  if (cat.includes('trouser') || cat.includes('pant') || cat.includes('bottom') || cat.includes('lower')) {
    return ['Colour', 'Fit', 'Pattern', 'Waist', 'Rise', 'Length', 'Closure', 'Pockets', 'Occasion'];
  }
  if (cat.includes('t-shirt') || cat.includes('tshirt')) {
    return ['Colour', 'Fit', 'Pattern', 'Neckline', 'Sleeves', 'Length', 'Occasion'];
  }
  if (cat.includes('shirt')) {
    return ['Colour', 'Fit', 'Pattern', 'Collar', 'Sleeves', 'Hemline', 'Occasion'];
  }
  if (cat.includes('jewel')) {
    return ['Colour', 'Finish', 'Plating', 'Closure', 'Occasion', 'Weight'];
  }
  if (cat.includes('set') || cat.includes('co-ord')) {
    return ['Colour', 'Set Contents', 'Pattern', 'Fit', 'Neckline', 'Sleeves', 'Bottom Fit', 'Occasion'];
  }
  if (cat.includes('dress')) {
    return ['Colour', 'Fit', 'Pattern', 'Neckline', 'Sleeves', 'Length', 'Occasion'];
  }
  return ['Colour', 'Pattern', 'Fit', 'Neckline', 'Sleeves', 'Length', 'Occasion'];
}

export interface ShippingSummaryItem {
  label: string;
}

/**
 * Dynamically builds concise shipping summary highlights from the actual current
 * RedMode store settings (never hardcoded conflicting commercial rules).
 */
export function buildShippingSummaryHighlights(
  settings?: Partial<StoreSettings> | null
): ShippingSummaryItem[] {
  const items: ShippingSummaryItem[] = [];
  const shippingCharges = Number(settings?.shippingCharges ?? settings?.shippingFee ?? 0);
  const freeThreshold = Number(settings?.freeShippingThreshold ?? 0);
  const codCharges = Number(settings?.codCharges ?? settings?.codFee ?? 0);
  const codThreshold = Number(settings?.codFreeThreshold ?? 0);

  if (shippingCharges === 0) {
    items.push({ label: 'Free Shipping across India on all orders.' });
  } else if (freeThreshold > 0) {
    items.push({
      label: `Free Shipping on orders above ₹${freeThreshold.toLocaleString('en-IN')}.`,
    });
  } else {
    items.push({
      label: `Standard shipping fee of ₹${shippingCharges.toLocaleString('en-IN')} applies at checkout.`,
    });
  }

  if (codCharges === 0) {
    items.push({ label: 'No extra COD charges — Cash on Delivery available.' });
  } else if (codThreshold > 0) {
    items.push({
      label: `₹${codCharges.toLocaleString('en-IN')} COD charges on COD orders below ₹${codThreshold.toLocaleString('en-IN')}.`,
    });
  } else {
    items.push({
      label: `₹${codCharges.toLocaleString('en-IN')} COD handling fee applies on Cash on Delivery orders.`,
    });
  }

  return items;
}
