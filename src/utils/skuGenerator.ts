import type { Product, SkuCodeMappings } from '../types.ts';

/**
 * RedMode Central SKU Code Mapping & Automatic Generation System
 * Format: CATEGORY-DESIGN-COLOUR-SIZE
 * Examples:
 *   TRS-STF-BLK-038 (Trouser / Straight Fit / Black / Size 38)
 *   KRT-ANK-RED-040 (Kurti / Anarkali / Red / Size 40)
 *
 * Uses strictly controlled mappings — never arbitrarily truncates product names.
 */

export const DEFAULT_SKU_CATEGORY_CODES: Record<string, string> = {
  trouser: 'TRS',
  trousers: 'TRS',
  kurti: 'KRT',
  kurtis: 'KRT',
  'kurti set': 'KST',
  'kurti sets': 'KST',
  bottom: 'BTM',
  bottoms: 'BTM',
  jewellery: 'JWL',
  jewelry: 'JWL',
  dress: 'DRS',
  dresses: 'DRS',
  shirt: 'SHR',
  shirts: 'SHR',
  't-shirt': 'TSH',
  't-shirts': 'TSH',
  tshirt: 'TSH',
  top: 'TOP',
  tops: 'TOP',
  palazzo: 'PLZ',
  palazzos: 'PLZ',
  saree: 'SAR',
  sarees: 'SAR',
  dupatta: 'DPT',
  'co-ord': 'CRD',
  'co-ord set': 'CRD',
  'co-ord sets': 'CRD',
  'gym lower': 'GML',
  'track pant': 'TRK',
};

export const DEFAULT_SKU_DESIGN_CODES_BY_CATEGORY: Record<string, Record<string, string>> = {
  TRS: {
    'straight fit': 'STF',
    'straight fit trouser': 'STF',
    straight: 'STF',
    'regular fit': 'RGF',
    'regular fit trouser': 'RGF',
    'wide leg': 'WDL',
    'wide leg trouser': 'WDL',
    'cigarette pants': 'CIG',
    'cigarette pant': 'CIG',
    palazzo: 'PLZ',
    'palazzo trouser': 'PLZ',
    'formal trouser': 'FRM',
    'tailored trousers': 'TLR',
    'tailored trouser': 'TLR',
    cargo: 'CRG',
    jogger: 'JGR',
    pleated: 'PLT',
    'ankle length': 'ANK',
    tapered: 'TPR',
    bootcut: 'BTC',
    flared: 'FLR',
    'slim fit': 'SLF',
  },
  KRT: {
    anarkali: 'ANK',
    'anarkali kurti': 'ANK',
    straight: 'STR',
    'straight kurti': 'STR',
    'straight fit': 'STF',
    'a-line': 'ALN',
    'a-line kurti': 'ALN',
    'a-line regular fit': 'ALN',
    'short kurti': 'SRT',
    'long kurti': 'LNG',
    printed: 'PRT',
    'printed kurti': 'PRT',
    embroidered: 'EMB',
    'embroidered kurti': 'EMB',
    chikankari: 'CHK',
    'chikankari kurti': 'CHK',
    solids: 'SLD',
    solid: 'SLD',
    'solid kurti': 'SLD',
    peplum: 'PEP',
    kaftan: 'KFT',
    flared: 'FLR',
    angrakha: 'AGR',
    'nyra cut': 'NYR',
    'alia cut': 'ALI',
  },
  KST: {
    '2-piece kurti set': '2PC',
    '3-piece kurti set': '3PC',
    'festive kurti sets': 'FST',
    'festive kurti set': 'FST',
    'anarkali set': 'ANK',
    'straight set': 'STR',
    'printed set': 'PRT',
    'embroidered set': 'EMB',
    'co-ord set': 'CRD',
    'kurti palazzo set': 'PLZ',
    'kurti trouser set': 'TRS',
  },
  BTM: {
    'flared palazzos': 'FPL',
    palazzo: 'PLZ',
    'straight pant': 'STF',
    'straight fit': 'STF',
    'cigarette pants': 'CIG',
    'dhoti pant': 'DHT',
    sharara: 'SHR',
    gharara: 'GHR',
    leggings: 'LEG',
  },
  DRS: {
    'midi dress': 'MID',
    midi: 'MID',
    'maxi dress': 'MAX',
    maxi: 'MAX',
    'a-line dress': 'ALN',
    'a-line': 'ALN',
    'fit & flare dress': 'FNF',
    'floral printed dress': 'FLP',
    'tiered cotton dress': 'TRD',
    'ethnic fusion dress': 'ETF',
    'co-ord dress set': 'CRD',
    'party & festive dress': 'PFV',
  },
  JWL: {
    earrings: 'EAR',
    necklace: 'NCK',
    bangles: 'BGL',
    kundan: 'KND',
    jhumka: 'JHM',
    set: 'SET',
    jewellery: 'STD',
  },
  SHR: {
    'casual shirt': 'CSL',
    'formal shirt': 'FRM',
    'oversized shirt': 'OVS',
    'linen shirt': 'LIN',
    'printed shirt': 'PRT',
  },
  TSH: {
    'crew neck t-shirt': 'CRW',
    'oversized t-shirt': 'OVS',
    'polo t-shirt': 'POL',
    'printed t-shirt': 'PRT',
  },
  GML: {
    'jogger track pant': 'JGR',
    'slim fit gym lower': 'SLF',
    'dry-fit track pant': 'DRF',
    'activewear lower': 'ACT',
  },
};

export const DEFAULT_SKU_COLOR_CODES: Record<string, string> = {
  black: 'BLK',
  'jet black': 'JBK',
  'onyx black': 'OBK',
  'midnight black': 'MBK',
  obsidian: 'OBS',
  noir: 'NOI',
  'charcoal black': 'CBK',
  ebony: 'EBN',
  'raven black': 'RBK',
  white: 'WHT',
  'ivory white': 'IVR',
  ivory: 'IVR',
  'soft ivory': 'SIV',
  'pearl white': 'PRL',
  'cloud white': 'CWT',
  'snow white': 'SWT',
  'chalk white': 'CKW',
  'off white': 'OFW',
  'vanilla cream': 'VCR',
  alabaster: 'ALB',
  'opal white': 'OPW',
  red: 'RED',
  'crimson red': 'CRM',
  crimson: 'CRM',
  'ruby red': 'RBY',
  'scarlet red': 'SCR',
  'cherry red': 'CHR',
  'brick red': 'BRK',
  'chili red': 'CHL',
  garnet: 'GRT',
  'wine red': 'WIN',
  wine: 'WIN',
  rust: 'RST',
  'rust terracotta': 'RTC',
  olive: 'OLV',
  'olive green': 'OLV',
  'olive mist': 'OLM',
  green: 'GRN',
  'sage green': 'SGE',
  sage: 'SGE',
  'moss green': 'MOS',
  'forest green': 'FRG',
  'jade green': 'JDE',
  'pine green': 'PNE',
  eucalyptus: 'EUC',
  'pistachio mint': 'PST',
  'emerald green': 'EMR',
  emerald: 'EMR',
  'bottle green': 'BTG',
  'army green': 'ARM',
  'seafoam green': 'SFM',
  'clover green': 'CLV',
  mint: 'MNT',
  blue: 'BLU',
  navy: 'NVY',
  'navy blue': 'NVY',
  'midnight navy': 'MNV',
  'indigo blue': 'IND',
  indigo: 'IND',
  'royal blue': 'RYL',
  'sky blue': 'SKY',
  'powder blue': 'PBL',
  'ocean blue': 'OCN',
  'azure blue': 'AZR',
  'cobalt blue': 'CBL',
  'steel blue': 'STB',
  'denim blue': 'DNM',
  'ice blue': 'ICB',
  'midnight blue': 'MBL',
  'regal navy': 'RGN',
  'deep sea navy': 'DSN',
  yellow: 'YLW',
  'mustard yellow': 'MST',
  mustard: 'MST',
  marigold: 'MRG',
  'sunshine yellow': 'SNY',
  'honey gold': 'HGL',
  gold: 'GLD',
  'amber glow': 'AMB',
  'lemon chiffon': 'LMN',
  'ochre yellow': 'OCH',
  buttercup: 'BTC',
  pink: 'PNK',
  'rose pink': 'RSP',
  'dusty rose': 'DRS',
  'blush pink': 'BLS',
  'soft blush': 'SBL',
  'baby pink': 'BPK',
  'rose mist': 'RSM',
  'powder pink': 'PPK',
  'salmon pink': 'SLM',
  'carnation pink': 'CRN',
  'coral rose': 'CRL',
  'flamingo pink': 'FLM',
  'mauve pink': 'MVP',
  rosewood: 'RSW',
  magenta: 'MGT',
  'rani pink': 'RNP',
  maroon: 'MRN',
  'deep maroon': 'DMN',
  burgundy: 'BRG',
  bordeaux: 'BDX',
  oxblood: 'OXB',
  'plum maroon': 'PMN',
  purple: 'PRP',
  'lavender mist': 'LAV',
  lavender: 'LAV',
  'lilac dream': 'LLC',
  lilac: 'LLC',
  'deep violet': 'VLT',
  violet: 'VLT',
  'plum purple': 'PLM',
  plum: 'PLM',
  mauve: 'MVU',
  'orchid purple': 'ORC',
  mulberry: 'MLR',
  grey: 'GRY',
  gray: 'GRY',
  charcoal: 'CHC',
  'charcoal grey': 'CHC',
  'slate grey': 'SLT',
  'silver grey': 'SLV',
  silver: 'SLV',
  'ash grey': 'ASH',
  'dove grey': 'DVE',
  'smoke grey': 'SMK',
  'heather grey': 'HTR',
  brown: 'BRN',
  mocha: 'MCH',
  cocoa: 'CCA',
  walnut: 'WLN',
  espresso: 'ESP',
  'chocolate brown': 'CHB',
  'caramel brown': 'CRB',
  'coffee brown': 'CFB',
  chestnut: 'CHS',
  cinnamon: 'CNM',
  'tawny brown': 'TWN',
  tan: 'TAN',
  beige: 'BGE',
  'warm beige': 'WBG',
  'sand beige': 'SBG',
  oatmeal: 'OAT',
  biscuit: 'BSC',
  camel: 'CML',
  khaki: 'KHK',
  'desert sand': 'DSD',
  ecru: 'ECR',
  mushroom: 'MSH',
  cream: 'CRE',
  'almond cream': 'ALC',
  'butter cream': 'BCR',
  'warm ivory': 'WIV',
  'linen cream': 'LCR',
  orange: 'ORG',
  'burnt orange': 'BGO',
  peach: 'PCH',
  'peach coral': 'PCC',
  tangerine: 'TNG',
  'copper sunset': 'CPR',
  'amber rust': 'AMR',
  teal: 'TEL',
  'teal emerald': 'TEL',
  'deep teal': 'DTL',
  'peacock teal': 'PTL',
  'ocean teal': 'OTL',
  multi: 'MLT',
  'multi color': 'MLT',
  multicolor: 'MLT',
  'floral multi': 'FMT',
  'printed multi': 'PMT',
  'festive multi': 'FSM',
  'pastel multi': 'PSM',
  'tie-dye multi': 'TDM',
  'ethnic multi': 'EMT',
  'abstract multi': 'AMT',
  standard: 'STD',
};

export const DEFAULT_SKU_SIZE_CODES: Record<string, string> = {
  xs: '036',
  s: '038',
  m: '040',
  l: '042',
  xl: '044',
  xxl: '046',
  '2xl': '046',
  '3xl': '048',
  '4xl': '050',
  'free size': 'FRS',
  freesize: 'FRS',
  'free-size': 'FRS',
  free: 'FRS',
  fs: 'FRS',
};

export const DEFAULT_SKU_CODE_MAPPINGS: SkuCodeMappings = {
  categoryCodes: { ...DEFAULT_SKU_CATEGORY_CODES },
  designCodesByCategory: Object.fromEntries(
    Object.entries(DEFAULT_SKU_DESIGN_CODES_BY_CATEGORY).map(([k, v]) => [k, { ...v }])
  ),
  colorCodes: { ...DEFAULT_SKU_COLOR_CODES },
  sizeCodes: { ...DEFAULT_SKU_SIZE_CODES },
};

const normalizeKey = (raw: string | undefined | null): string =>
  String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');

export const sanitizeSkuCodeToken = (raw: string | undefined | null, maxLen = 6): string =>
  String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, maxLen);

export function getEffectiveSkuMappings(custom?: Partial<SkuCodeMappings> | null): SkuCodeMappings {
  const categoryCodes: Record<string, string> = { ...DEFAULT_SKU_CATEGORY_CODES };
  if (custom?.categoryCodes && typeof custom.categoryCodes === 'object') {
    Object.entries(custom.categoryCodes).forEach(([k, v]) => {
      const nk = normalizeKey(k);
      const code = sanitizeSkuCodeToken(v, 5);
      if (nk && code) categoryCodes[nk] = code;
    });
  }

  const designCodesByCategory: Record<string, Record<string, string>> = {};
  Object.entries(DEFAULT_SKU_DESIGN_CODES_BY_CATEGORY).forEach(([catCode, map]) => {
    designCodesByCategory[catCode] = { ...map };
  });
  if (custom?.designCodesByCategory && typeof custom.designCodesByCategory === 'object') {
    Object.entries(custom.designCodesByCategory).forEach(([rawCatCode, map]) => {
      const catCode = sanitizeSkuCodeToken(rawCatCode, 5);
      if (!catCode || !map || typeof map !== 'object') return;
      if (!designCodesByCategory[catCode]) designCodesByCategory[catCode] = {};
      Object.entries(map).forEach(([dName, dCode]) => {
        const nd = normalizeKey(dName);
        const code = sanitizeSkuCodeToken(dCode, 5);
        if (nd && code) designCodesByCategory[catCode][nd] = code;
      });
    });
  }

  const colorCodes: Record<string, string> = { ...DEFAULT_SKU_COLOR_CODES };
  if (custom?.colorCodes && typeof custom.colorCodes === 'object') {
    Object.entries(custom.colorCodes).forEach(([k, v]) => {
      const nk = normalizeKey(k);
      const code = sanitizeSkuCodeToken(v, 5);
      if (nk && code) colorCodes[nk] = code;
    });
  }

  const sizeCodes: Record<string, string> = { ...DEFAULT_SKU_SIZE_CODES };
  if (custom?.sizeCodes && typeof custom.sizeCodes === 'object') {
    Object.entries(custom.sizeCodes).forEach(([k, v]) => {
      const nk = normalizeKey(k);
      const code = sanitizeSkuCodeToken(v, 5);
      if (nk && code) sizeCodes[nk] = code;
    });
  }

  return { categoryCodes, designCodesByCategory, colorCodes, sizeCodes };
}

export function sanitizeSkuMappingsForSave(input: any): SkuCodeMappings {
  const cleanMap = (obj: any): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!obj || typeof obj !== 'object') return out;
    Object.entries(obj).forEach(([k, v]) => {
      const nk = normalizeKey(k);
      const code = sanitizeSkuCodeToken(String(v || ''), 5);
      if (nk && code) out[nk] = code;
    });
    return out;
  };

  const designOut: Record<string, Record<string, string>> = {};
  if (input?.designCodesByCategory && typeof input.designCodesByCategory === 'object') {
    Object.entries(input.designCodesByCategory).forEach(([catCode, map]) => {
      const cleanCat = sanitizeSkuCodeToken(catCode, 5);
      if (!cleanCat) return;
      const cleaned = cleanMap(map);
      if (Object.keys(cleaned).length > 0) designOut[cleanCat] = cleaned;
    });
  }

  return {
    categoryCodes: cleanMap(input?.categoryCodes),
    designCodesByCategory: designOut,
    colorCodes: cleanMap(input?.colorCodes),
    sizeCodes: cleanMap(input?.sizeCodes),
  };
}

export interface CodeResolutionResult {
  code: string;
  mapped: boolean;
  sourceLabel: string;
}

export function resolveCategorySkuCode(
  categoryName: string | undefined | null,
  mappings?: Partial<SkuCodeMappings> | null
): CodeResolutionResult {
  const eff = getEffectiveSkuMappings(mappings);
  const key = normalizeKey(categoryName);
  if (!key) return { code: 'GEN', mapped: false, sourceLabel: '' };
  if (eff.categoryCodes[key]) {
    return { code: eff.categoryCodes[key], mapped: true, sourceLabel: String(categoryName).trim() };
  }
  return { code: 'GEN', mapped: false, sourceLabel: String(categoryName).trim() };
}

export function resolveDesignSkuCode(
  categoryCode: string,
  designName: string | undefined | null,
  mappings?: Partial<SkuCodeMappings> | null
): CodeResolutionResult {
  const eff = getEffectiveSkuMappings(mappings);
  const cleanCat = sanitizeSkuCodeToken(categoryCode, 5);
  const key = normalizeKey(designName);
  if (!key) return { code: 'STD', mapped: false, sourceLabel: '' };

  const catDesigns = eff.designCodesByCategory[cleanCat] || {};
  if (catDesigns[key]) {
    return { code: catDesigns[key], mapped: true, sourceLabel: String(designName).trim() };
  }

  // Exact word-phrase match inside controlled category designs (e.g. "Anarkali Kurti" matches "Anarkali")
  const matchedEntry = Object.entries(catDesigns).find(([k]) => k === key || key.includes(k));
  if (matchedEntry && matchedEntry[0].length >= 4) {
    return { code: matchedEntry[1], mapped: true, sourceLabel: String(designName).trim() };
  }

  return { code: 'STD', mapped: false, sourceLabel: String(designName).trim() };
}

export function resolveColorSkuCode(
  colorName: string | undefined | null,
  mappings?: Partial<SkuCodeMappings> | null,
  explicitColorCode?: string | null
): CodeResolutionResult {
  const eff = getEffectiveSkuMappings(mappings);
  const key = normalizeKey(colorName);
  if (!key) return { code: 'STD', mapped: false, sourceLabel: '' };

  if (eff.colorCodes[key]) {
    return { code: eff.colorCodes[key], mapped: true, sourceLabel: String(colorName).trim() };
  }

  // Check primary segment for compound names like "Rose Pink & White" -> "Rose Pink"
  const primaryPart = normalizeKey(key.split(/&|\/|,/)[0]);
  if (primaryPart && eff.colorCodes[primaryPart]) {
    return { code: eff.colorCodes[primaryPart], mapped: true, sourceLabel: String(colorName).trim() };
  }

  // Honor explicit 2-5 char standardized code already saved on color variant if custom
  const cleanExplicit = sanitizeSkuCodeToken(explicitColorCode, 5);
  if (cleanExplicit && cleanExplicit.length >= 2) {
    return { code: cleanExplicit, mapped: true, sourceLabel: String(colorName).trim() };
  }

  return { code: 'CLR', mapped: false, sourceLabel: String(colorName).trim() };
}

export function resolveSizeSkuCode(
  sizeValue: string | undefined | null,
  mappings?: Partial<SkuCodeMappings> | null
): string {
  const eff = getEffectiveSkuMappings(mappings);
  const raw = String(sizeValue || '').trim();
  if (!raw) return 'FRS';

  const key = normalizeKey(raw);
  if (eff.sizeCodes && eff.sizeCodes[key]) {
    return eff.sizeCodes[key];
  }

  // Pure numeric size (e.g. 38 -> 038, 40 -> 040, 28 -> 028)
  if (/^\d{1,3}$/.test(raw)) {
    return raw.padStart(3, '0');
  }

  // Combined label like "S-38", "M - 40", "38 (S)"
  const numericMatch = raw.match(/(?:^|\D)(\d{2,3})(?:\D|$)/);
  if (numericMatch) {
    const n = parseInt(numericMatch[1], 10);
    if (n >= 20 && n <= 60) {
      return String(n).padStart(3, '0');
    }
  }

  const alpha = sanitizeSkuCodeToken(raw, 4);
  return alpha || 'FRS';
}

export interface GeneratedSkuDetails {
  sku: string;
  parentSku: string;
  categoryCode: string;
  designCode: string;
  colorCode: string;
  sizeCode: string;
  unmappedParts: Array<'category' | 'design' | 'colour'>;
}

/**
 * Builds the parent style SKU prefix in controlled format: CATEGORY-DESIGN (e.g. TRS-STF, KRT-ANK).
 */
export function buildParentSku(params: {
  category?: string | null;
  design?: string | null;
  subcategory?: string | null;
  mappings?: Partial<SkuCodeMappings> | null;
}): { parentSku: string; categoryCode: string; designCode: string; unmappedParts: Array<'category' | 'design'> } {
  const cat = resolveCategorySkuCode(params.category, params.mappings);
  const designInput = (params.design || '').trim() || (params.subcategory || '').trim();
  const dsn = resolveDesignSkuCode(cat.code, designInput, params.mappings);
  const unmappedParts: Array<'category' | 'design'> = [];
  if (!cat.mapped && params.category?.trim()) unmappedParts.push('category');
  if (!dsn.mapped && designInput) unmappedParts.push('design');
  return {
    parentSku: `${cat.code}-${dsn.code}`,
    categoryCode: cat.code,
    designCode: dsn.code,
    unmappedParts,
  };
}

/**
 * Generates an employee-friendly warehouse variant SKU: CATEGORY-DESIGN-COLOUR-SIZE
 * Example: TRS-STF-BLK-038, KRT-ANK-RED-040
 */
export function generateStructuredVariantSku(params: {
  category?: string | null;
  design?: string | null;
  subcategory?: string | null;
  colorName?: string | null;
  colorCode?: string | null;
  size?: string | null;
  mappings?: Partial<SkuCodeMappings> | null;
}): GeneratedSkuDetails {
  const cat = resolveCategorySkuCode(params.category, params.mappings);
  const designInput = (params.design || '').trim() || (params.subcategory || '').trim();
  const dsn = resolveDesignSkuCode(cat.code, designInput, params.mappings);
  const clr = resolveColorSkuCode(params.colorName, params.mappings, params.colorCode);
  const sz = resolveSizeSkuCode(params.size, params.mappings);

  const unmappedParts: Array<'category' | 'design' | 'colour'> = [];
  if (!cat.mapped && params.category?.trim()) unmappedParts.push('category');
  if (!dsn.mapped && designInput) unmappedParts.push('design');
  if (!clr.mapped && params.colorName?.trim()) unmappedParts.push('colour');

  const parentSku = `${cat.code}-${dsn.code}`;
  const sku = `${cat.code}-${dsn.code}-${clr.code}-${sz}`;
  return {
    sku,
    parentSku,
    categoryCode: cat.code,
    designCode: dsn.code,
    colorCode: clr.code,
    sizeCode: sz,
    unmappedParts,
  };
}

/**
 * Extracts all variant SKUs from a product record for server/client uniqueness checks.
 */
export function collectProductVariantSkus(product: Partial<Product> | any): string[] {
  if (!product || typeof product !== 'object') return [];
  const skus: string[] = [];
  const inactiveSet = new Set<string>(
    Array.isArray(product.inactiveRowKeys) ? product.inactiveRowKeys.map(String) : []
  );

  if (Array.isArray(product.colorOptions) && product.colorOptions.length > 0) {
    product.colorOptions.forEach((c: any, cIdx: number) => {
      if (c?.skuBySize && typeof c.skuBySize === 'object') {
        Object.entries(c.skuBySize).forEach(([sz, rawSku]) => {
          const val = String(rawSku || '').trim().toUpperCase();
          if (!val) return;
          const rowKey = `var_col-${cIdx}_${sz === 'Free size' ? 'freesize' : sz}`;
          const legacyKey = `var_${cIdx}_${sz === 'Free size' ? 'freesize' : sz}`;
          if (!inactiveSet.has(rowKey) && !inactiveSet.has(legacyKey)) {
            skus.push(val);
          }
        });
      }
    });
  } else if (product.skuBySize && typeof product.skuBySize === 'object') {
    Object.values(product.skuBySize).forEach((rawSku) => {
      const val = String(rawSku || '').trim().toUpperCase();
      if (val) skus.push(val);
    });
  }

  return skus;
}

export interface SkuConflict {
  sku: string;
  reason: 'duplicate_in_product' | 'duplicate_in_catalog';
  conflictingProductId?: string;
  conflictingProductName?: string;
}

/**
 * Checks a product's variant SKUs for duplicates within itself and across all other catalog products.
 */
export function findProductSkuConflicts(
  candidateProduct: Partial<Product> | any,
  existingProducts: Array<Partial<Product> | any>
): SkuConflict[] {
  const conflicts: SkuConflict[] = [];
  const seenInSelf = new Set<string>();
  const candidateId = candidateProduct?.id ? String(candidateProduct.id) : '';

  // Map every SKU already assigned to OTHER products
  const otherSkuMap = new Map<string, { id: string; name: string }>();
  (existingProducts || []).forEach((p) => {
    if (!p || (candidateId && String(p.id) === candidateId)) return;
    const owner = { id: String(p.id || ''), name: String(p.name || 'Existing Product') };
    collectProductVariantSkus(p).forEach((s) => {
      if (!otherSkuMap.has(s)) otherSkuMap.set(s, owner);
    });
  });

  const selfSkus = collectProductVariantSkus(candidateProduct);
  selfSkus.forEach((sku) => {
    if (seenInSelf.has(sku)) {
      if (!conflicts.some((c) => c.sku === sku && c.reason === 'duplicate_in_product')) {
        conflicts.push({ sku, reason: 'duplicate_in_product' });
      }
    } else {
      seenInSelf.add(sku);
    }

    const otherOwner = otherSkuMap.get(sku);
    if (otherOwner) {
      if (!conflicts.some((c) => c.sku === sku && c.reason === 'duplicate_in_catalog')) {
        conflicts.push({
          sku,
          reason: 'duplicate_in_catalog',
          conflictingProductId: otherOwner.id,
          conflictingProductName: otherOwner.name,
        });
      }
    }
  });

  return conflicts;
}

/**
 * Resolves the exact saved variant SKU for an order item from the live product catalog
 * at the moment an order is placed. Returns undefined when no SKU exists (never invents one).
 */
export function resolveOrderItemSku(
  product: Partial<Product> | any,
  sizeKey?: string | null,
  colorName?: string | null
): string | undefined {
  if (!product || typeof product !== 'object') return undefined;
  const cleanSize = String(sizeKey || '').trim();
  const cleanColor = String(colorName || '').trim().toLowerCase();

  if (cleanColor && Array.isArray(product.colorOptions)) {
    const matchedColor = product.colorOptions.find(
      (c: any) => String(c?.name || '').trim().toLowerCase() === cleanColor
    );
    if (matchedColor) {
      if (cleanSize && matchedColor.skuBySize && matchedColor.skuBySize[cleanSize]) {
        const val = String(matchedColor.skuBySize[cleanSize]).trim();
        if (val) return val;
      }
      if (matchedColor.skuBySize) {
        const ciKey = Object.keys(matchedColor.skuBySize).find(
          (k) => k.trim().toLowerCase() === cleanSize.toLowerCase()
        );
        if (ciKey && String(matchedColor.skuBySize[ciKey]).trim()) {
          return String(matchedColor.skuBySize[ciKey]).trim();
        }
      }
      if (matchedColor.sku && String(matchedColor.sku).trim()) {
        return String(matchedColor.sku).trim();
      }
    }
  }

  if (cleanSize && product.skuBySize && product.skuBySize[cleanSize]) {
    const val = String(product.skuBySize[cleanSize]).trim();
    if (val) return val;
  }
  if (product.skuBySize) {
    const ciKey = Object.keys(product.skuBySize).find(
      (k) => k.trim().toLowerCase() === cleanSize.toLowerCase()
    );
    if (ciKey && String(product.skuBySize[ciKey]).trim()) {
      return String(product.skuBySize[ciKey]).trim();
    }
  }
  if (product.sku && String(product.sku).trim()) {
    return String(product.sku).trim();
  }
  return undefined;
}

/**
 * Resolves the human-readable Design / Fit label stored on a product for order snapshots.
 */
export function resolveProductDesignLabel(product: Partial<Product> | any): string | undefined {
  if (!product || typeof product !== 'object') return undefined;
  const candidate =
    String(product.typeStyle || '').trim() ||
    String(product.kurtiType || '').trim() ||
    String(product.subcategory || '').trim() ||
    String(product.fit || '').trim();
  return candidate || undefined;
}
