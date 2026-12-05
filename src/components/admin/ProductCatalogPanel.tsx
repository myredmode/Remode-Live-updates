import React, { useState, useMemo, useEffect, useCallback } from 'react';
import {
  Search,
  Layers,
  Plus,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Check,
  Copy,
  Edit2,
  Trash2,
  MoreHorizontal,
  SlidersHorizontal,
  Download,
  X,
  AlertTriangle,
  Package,
  CheckCircle2,
} from 'lucide-react';
import { Product, Category, ColorVariant, AdminUser } from '../../types';
import { AdminPermission } from '../../utils/rbac';
import { PermissionGuard } from './AccessDeniedNotice';
import { StaffActivityMonitor } from './StaffActivityMonitor';
import {
  BASE_COLORS,
  QUICK_FANCY_PRESETS,
  MULTI_COLOR_GRADIENT,
  isMultiColorName,
  isValidHex,
} from './colorData';

interface ProductCatalogPanelProps {
  products: Product[];
  categories: Category[];
  currentAdminUser: AdminUser;
  can: (permission: AdminPermission) => boolean;
  catalogCategoryFilter: string;
  setCatalogCategoryFilter: (cat: string) => void;
  catalogSearch?: string;
  setCatalogSearch?: (q: string) => void;
  onOpenCategoriesAndBanners: () => void;
  onOpenAddProduct: () => void;
  onEditProduct: (product: Product, colorIndex?: number) => void;
  onUpdateProduct: (productId: string, updates: Partial<Product>) => void;
  onDeleteProduct: (productId: string) => void;
  onShowFeedback: (message: string, type?: 'success' | 'error') => void;
}

interface NormalizedSizeEntry {
  size: string;
  stock: number;
  order: number;
}

interface NormalizedColorVariant {
  colorIndex: number;
  name: string;
  hex: string;
  isMulticolor: boolean;
  sku: string;
  image: string;
  photoCount: number;
  price: number;
  mrp: number;
  discountPercent: number;
  totalStock: number;
  sizeEntries: NormalizedSizeEntry[];
  rawVariant?: ColorVariant;
}

interface GroupedProductSummary {
  product: Product;
  parentSku: string;
  isPublished: boolean;
  variants: NormalizedColorVariant[];
  colorCount: number;
  totalSizeVariants: number;
  totalStock: number;
  fromPrice: number;
  hasLowStock: boolean;
  isOutOfStock: boolean;
}

const SIZE_ORDER: Record<string, number> = {
  XXS: 1,
  '32': 1,
  XS: 2,
  '34': 2,
  S: 3,
  '36': 3,
  M: 4,
  '38': 4,
  L: 5,
  '40': 5,
  XL: 6,
  '42': 6,
  XXL: 7,
  '2XL': 7,
  '44': 7,
  '3XL': 8,
  XXXL: 8,
  '46': 8,
  '4XL': 9,
  '48': 9,
  '5XL': 10,
  '50': 10,
  'FREE SIZE': 20,
  FREESIZE: 20,
  STANDARD: 21,
};

function getSizeSortRank(size: string): number {
  const clean = size.trim().toUpperCase();
  if (SIZE_ORDER[clean] !== undefined) return SIZE_ORDER[clean];
  const numeric = parseInt(clean, 10);
  if (!Number.isNaN(numeric)) return numeric;
  return 50;
}

function getMinPositivePrice(map?: Record<string, number>): number | undefined {
  if (!map) return undefined;
  const nums = Object.values(map)
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0);
  return nums.length > 0 ? Math.min(...nums) : undefined;
}

function resolveAccurateColorHex(
  colorName?: string,
  providedHex?: string
): { hex: string; isMulticolor: boolean } {
  const name = (colorName || '').trim();
  const lower = name.toLowerCase();

  if (isMultiColorName(name)) {
    return { hex: '#EC4899', isMulticolor: true };
  }

  const isExplicitBlackName =
    lower.includes('black') ||
    lower.includes('noir') ||
    lower.includes('onyx') ||
    lower.includes('ebony') ||
    lower.includes('obsidian') ||
    lower.includes('charcoal') ||
    lower.includes('raven');

  if (providedHex && isValidHex(providedHex)) {
    const normHex = providedHex.trim().toUpperCase();
    const isGenericBlackFallback =
      normHex === '#000000' || normHex === '#000' || normHex === '#18181B';
    if (!isGenericBlackFallback || isExplicitBlackName || !lower || lower === 'standard') {
      return { hex: normHex, isMulticolor: false };
    }
  }

  const presetMatch = QUICK_FANCY_PRESETS.find((p) => p.name.toLowerCase() === lower);
  if (presetMatch) return { hex: presetMatch.hex, isMulticolor: false };

  for (const base of BASE_COLORS) {
    const subMatch = base.suggestions.find((s) => s.name.toLowerCase() === lower);
    if (subMatch) return { hex: subMatch.hex, isMulticolor: false };
  }

  const keywordColors: Array<[string, string]> = [
    ['maroon', '#722F37'],
    ['wine', '#722F37'],
    ['burgundy', '#800020'],
    ['mustard', '#E1AD01'],
    ['haldi', '#E1AD01'],
    ['yellow', '#EAB308'],
    ['gold', '#C9A227'],
    ['magenta', '#C2185B'],
    ['rani', '#D81B60'],
    ['fuchsia', '#C026D3'],
    ['peach', '#F4A688'],
    ['coral', '#F07167'],
    ['rose', '#D47A8A'],
    ['pink', '#E88DA3'],
    ['lavender', '#B8A9D9'],
    ['lilac', '#C8A2C8'],
    ['purple', '#7E3AF2'],
    ['violet', '#5B21B6'],
    ['plum', '#6B2D5C'],
    ['turquoise', '#0D9488'],
    ['rama', '#0F766E'],
    ['teal', '#008080'],
    ['peacock', '#0B5D69'],
    ['mint', '#74C69D'],
    ['pistachio', '#93C572'],
    ['sage', '#82976F'],
    ['olive', '#556B2F'],
    ['emerald', '#047857'],
    ['mehendi', '#6B7B32'],
    ['green', '#2E7D32'],
    ['navy', '#1E3A8A'],
    ['indigo', '#3730A3'],
    ['royal', '#2563EB'],
    ['sky', '#60A5FA'],
    ['powder blue', '#93C5FD'],
    ['blue', '#2563EB'],
    ['rust', '#B7410E'],
    ['terracotta', '#C2593F'],
    ['orange', '#EA580C'],
    ['red', '#C62828'],
    ['crimson', '#991B1B'],
    ['ivory', '#F6F2E7'],
    ['off white', '#F5F4F0'],
    ['cream', '#F3E9D2'],
    ['beige', '#D8C7A8'],
    ['sand', '#D4BC94'],
    ['khaki', '#B5A17E'],
    ['white', '#F8FAFC'],
    ['brown', '#6D4C41'],
    ['mocha', '#5C4033'],
    ['coffee', '#5D4037'],
    ['grey', '#64748B'],
    ['gray', '#64748B'],
    ['silver', '#CBD5E1'],
    ['black', '#1E293B'],
  ];

  for (const [kw, hex] of keywordColors) {
    if (lower.includes(kw)) return { hex, isMulticolor: false };
  }

  return { hex: '#94A3B8', isMulticolor: false };
}

function computeGroupedProduct(product: Product): GroupedProductSummary {
  const parentSku = (product.sku || product.id).trim();
  const isPublished = product.published !== false;
  const hasColorOptions = Array.isArray(product.colorOptions) && product.colorOptions.length > 0;

  const variants: NormalizedColorVariant[] = hasColorOptions
    ? product.colorOptions!.map((col, idx) => {
        const colorName = (col.name || 'Standard').trim();
        const { hex, isMulticolor } = resolveAccurateColorHex(colorName, col.hex);
        const variantSku =
          (col.sku && col.sku.trim()) ||
          (product.sku
            ? `${product.sku}-${colorName.replace(/[^A-Za-z0-9]/g, '').slice(0, 3).toUpperCase() || idx + 1}`
            : `${product.id}-${idx + 1}`);

        const galleryImages = Array.isArray(col.images)
          ? col.images.filter((img): img is string => Boolean(img && img.trim()))
          : [];
        const primaryImg = (col.image && col.image.trim()) || galleryImages[0] || product.mainImage || '';
        const photoCount =
          galleryImages.length > 0
            ? galleryImages.length
            : col.image && col.image.trim()
            ? 1
            : product.images?.filter(Boolean).length || (primaryImg ? 1 : 0);

        // Preserve exact per-color stock without double-counting parent stock across colors
        const hasOwnStockMap = Boolean(
          col.stockBySize && Object.keys(col.stockBySize).length > 0
        );
        const stockSource: Record<string, number> = hasOwnStockMap
          ? col.stockBySize!
          : product.colorOptions!.length === 1
          ? product.stockBySize || {}
          : {};

        const declaredSizes =
          col.sizes && col.sizes.length > 0
            ? col.sizes
            : Object.keys(stockSource).length > 0
            ? Object.keys(stockSource)
            : product.sizes && product.sizes.length > 0
            ? product.sizes
            : Object.keys(product.stockBySize || {});

        const uniqueSizes = Array.from(
          new Set([...declaredSizes, ...Object.keys(stockSource)])
        );

        const sizeEntries: NormalizedSizeEntry[] = uniqueSizes
          .map((sz) => ({
            size: sz,
            stock: Math.max(0, Number(stockSource[sz]) || 0),
            order: getSizeSortRank(sz),
          }))
          .sort((a, b) => a.order - b.order || a.size.localeCompare(b.size));

        const totalStock = sizeEntries.reduce((sum, entry) => sum + entry.stock, 0);

        const price =
          Number(col.price) ||
          getMinPositivePrice(col.priceBySize) ||
          Number(product.price) ||
          getMinPositivePrice(product.priceBySize) ||
          0;
        const mrp =
          Number(col.mrp) ||
          getMinPositivePrice(col.mrpBySize) ||
          Number(product.mrp) ||
          getMinPositivePrice(product.mrpBySize) ||
          price;
        const discountPercent =
          mrp > price && mrp > 0 ? Math.round(((mrp - price) / mrp) * 100) : 0;

        return {
          colorIndex: idx,
          name: colorName,
          hex,
          isMulticolor,
          sku: variantSku,
          image: primaryImg,
          photoCount,
          price,
          mrp,
          discountPercent,
          totalStock,
          sizeEntries,
          rawVariant: col,
        };
      })
    : (() => {
        const colorName = (product.color || 'Standard').trim();
        const { hex, isMulticolor } = resolveAccurateColorHex(colorName);
        const stockSource = product.stockBySize || {};
        const declaredSizes =
          product.sizes && product.sizes.length > 0
            ? product.sizes
            : Object.keys(stockSource);
        const uniqueSizes = Array.from(
          new Set([...declaredSizes, ...Object.keys(stockSource)])
        );

        const sizeEntries: NormalizedSizeEntry[] = uniqueSizes
          .map((sz) => ({
            size: sz,
            stock: Math.max(0, Number(stockSource[sz]) || 0),
            order: getSizeSortRank(sz),
          }))
          .sort((a, b) => a.order - b.order || a.size.localeCompare(b.size));

        const totalStock = sizeEntries.reduce((sum, entry) => sum + entry.stock, 0);
        const price = Number(product.price) || getMinPositivePrice(product.priceBySize) || 0;
        const mrp = Number(product.mrp) || getMinPositivePrice(product.mrpBySize) || price;
        const discountPercent =
          mrp > price && mrp > 0 ? Math.round(((mrp - price) / mrp) * 100) : 0;

        const galleryImages = Array.isArray(product.images)
          ? product.images.filter((img): img is string => Boolean(img && img.trim()))
          : [];
        const primaryImg = (product.mainImage && product.mainImage.trim()) || galleryImages[0] || '';
        const photoCount = galleryImages.length > 0 ? galleryImages.length : primaryImg ? 1 : 0;

        return [
          {
            colorIndex: 0,
            name: colorName,
            hex,
            isMulticolor,
            sku: parentSku,
            image: primaryImg,
            photoCount,
            price,
            mrp,
            discountPercent,
            totalStock,
            sizeEntries,
          },
        ];
      })();

  const colorCount = variants.length;
  const totalSizeVariants = variants.reduce((sum, v) => sum + v.sizeEntries.length, 0);

  const variantStockSum = variants.reduce((sum, v) => sum + v.totalStock, 0);
  const parentOwnStockSum = Object.values(product.stockBySize || {}).reduce<number>(
    (acc, val) => acc + Math.max(0, Number(val) || 0),
    0
  );
  const anyVariantHasOwnStockMap =
    hasColorOptions &&
    product.colorOptions!.some((c) => c.stockBySize && Object.keys(c.stockBySize).length > 0);
  const totalStock =
    anyVariantHasOwnStockMap || !hasColorOptions ? variantStockSum : parentOwnStockSum;

  const positivePrices = variants.map((v) => v.price).filter((p) => p > 0);
  const fromPrice =
    positivePrices.length > 0 ? Math.min(...positivePrices) : Number(product.price) || 0;

  const isOutOfStock = totalStock === 0;
  const hasLowStock =
    !isOutOfStock &&
    (totalStock < 10 ||
      variants.some(
        (v) =>
          v.totalStock === 0 ||
          v.totalStock < 10 ||
          v.sizeEntries.some((s) => s.stock > 0 && s.stock < 10)
      ));

  return {
    product,
    parentSku,
    isPublished,
    variants,
    colorCount,
    totalSizeVariants,
    totalStock,
    fromPrice,
    hasLowStock,
    isOutOfStock,
  };
}

function escapeCsvCell(value: string | number | undefined | null): string {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const ProductThumb: React.FC<{
  src?: string;
  alt: string;
  className?: string;
}> = ({ src, alt, className = 'w-[52px] h-[68px]' }) => {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  if (!src || failed) {
    return (
      <div
        className={`${className} rounded-md border border-slate-200 bg-slate-100 flex items-center justify-center text-slate-400 shrink-0`}
        aria-label={alt}
      >
        <Package className="w-4 h-4" />
      </div>
    );
  }

  return (
    <img
      src={src}
      alt={alt}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
      className={`${className} rounded-md object-cover border border-slate-200 bg-slate-50 shrink-0`}
    />
  );
};

const ColorDot: React.FC<{
  hex: string;
  isMulticolor: boolean;
  name: string;
  sizeClass?: string;
}> = ({ hex, isMulticolor, name, sizeClass = 'w-3 h-3' }) => (
  <span
    title={name}
    aria-label={name}
    className={`${sizeClass} rounded-full shrink-0 ring-1 ring-black/20 inline-block`}
    style={
      isMulticolor
        ? { backgroundImage: MULTI_COLOR_GRADIENT }
        : { backgroundColor: hex }
    }
  />
);

export const ProductCatalogPanel: React.FC<ProductCatalogPanelProps> = ({
  products,
  categories,
  currentAdminUser,
  can,
  catalogCategoryFilter,
  setCatalogCategoryFilter,
  catalogSearch,
  setCatalogSearch,
  onOpenCategoriesAndBanners,
  onOpenAddProduct,
  onEditProduct,
  onUpdateProduct,
  onDeleteProduct,
  onShowFeedback,
}) => {
  // Search & Filter States (synced with global AdminPanel catalogSearch if provided)
  const [internalSearchQuery, setInternalSearchQuery] = useState('');
  const searchQuery = catalogSearch !== undefined ? catalogSearch : internalSearchQuery;
  const setSearchQuery = useCallback(
    (value: string) => {
      if (setCatalogSearch) {
        setCatalogSearch(value);
      } else {
        setInternalSearchQuery(value);
      }
    },
    [setCatalogSearch]
  );

  const [isFilterOpen, setIsFilterOpen] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [colorFilter, setColorFilter] = useState<string>('all');
  const [stockFilter, setStockFilter] = useState<
    'all' | 'in-stock' | 'low-stock' | 'out-of-stock'
  >('all');
  const [priceFilter, setPriceFilter] = useState<
    'all' | 'under-500' | '500-999' | '1000-1999' | '2000-plus'
  >('all');
  const [badgeFilter, setBadgeFilter] = useState<'all' | 'launch' | 'best' | 'festive'>('all');

  // Pagination States
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(15);

  // Accordion Expansion States
  // Parent products expand independently; within a single parent, ONLY 1 color can be expanded at a time.
  const [expandedProductIds, setExpandedProductIds] = useState<string[]>([]);
  const [expandedColorByProduct, setExpandedColorByProduct] = useState<
    Record<string, number | null>
  >({});

  // Bulk Selection States (Supports parent products AND individual color variants)
  const [selectedProductIds, setSelectedProductIds] = useState<string[]>([]);
  const [selectedVariantKeys, setSelectedVariantKeys] = useState<string[]>([]);

  // Inline Interactive Menus & Confirmation Modals
  const [copiedSku, setCopiedSku] = useState<string | null>(null);
  const [openMoreMenuKey, setOpenMoreMenuKey] = useState<string | null>(null);
  const [productToDelete, setProductToDelete] = useState<Product | null>(null);
  const [colorVariantToDelete, setColorVariantToDelete] = useState<{
    product: Product;
    variant: NormalizedColorVariant;
  } | null>(null);
  const [showBulkDeleteModal, setShowBulkDeleteModal] = useState(false);
  const [showBulkVariantDeleteModal, setShowBulkVariantDeleteModal] = useState(false);

  // Close menus on Escape
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsFilterOpen(false);
        setOpenMoreMenuKey(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Compute grouped product summaries from live database records
  const groupedProducts = useMemo<GroupedProductSummary[]>(
    () => products.map(computeGroupedProduct),
    [products]
  );

  // Distinct available colors across catalog for the Color Filter
  const availableColors = useMemo(() => {
    const map = new Map<string, { name: string; hex: string; isMulticolor: boolean }>();
    groupedProducts.forEach((g) => {
      g.variants.forEach((v) => {
        const key = v.name.toLowerCase();
        if (!map.has(key)) {
          map.set(key, { name: v.name, hex: v.hex, isMulticolor: v.isMulticolor });
        }
      });
    });
    return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name));
  }, [groupedProducts]);

  // Helper matching category filter (shared by both tab counts and product filter for 100% count accuracy)
  const matchesCategory = useCallback((product: Product, filterVal: string): boolean => {
    if (filterVal === 'all') return true;
    const prodCat = (product.category || '').toLowerCase();
    const target = filterVal.toLowerCase();
    if (prodCat.includes(target) || prodCat === target) return true;
    if (target === 'trouser' && (prodCat.includes('trouser') || prodCat.includes('bottom'))) {
      return true;
    }
    return false;
  }, []);

  // Filtered Grouped Products
  const filteredGroupedProducts = useMemo(() => {
    return groupedProducts.filter((item) => {
      const p = item.product;

      // 1. Category Filter
      if (!matchesCategory(p, catalogCategoryFilter)) return false;

      // 2. Search (Product Name, Color Name, Parent SKU, Variant SKU, Size SKU)
      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const nameMatch = (p.name || '').toLowerCase().includes(q);
        const parentSkuMatch = item.parentSku.toLowerCase().includes(q);
        const categoryMatch =
          (p.category || '').toLowerCase().includes(q) ||
          (p.subcategory || '').toLowerCase().includes(q);
        const variantMatch = item.variants.some(
          (v) =>
            v.name.toLowerCase().includes(q) ||
            v.sku.toLowerCase().includes(q) ||
            Object.values(v.rawVariant?.skuBySize || {}).some((s) =>
              String(s).toLowerCase().includes(q)
            )
        );
        const productSizeSkuMatch = Object.values(p.skuBySize || {}).some((s) =>
          String(s).toLowerCase().includes(q)
        );

        if (
          !nameMatch &&
          !parentSkuMatch &&
          !categoryMatch &&
          !variantMatch &&
          !productSizeSkuMatch
        ) {
          return false;
        }
      }

      // 3. Product Status Filter
      if (statusFilter === 'active' && !item.isPublished) return false;
      if (statusFilter === 'inactive' && item.isPublished) return false;

      // 4. Color Filter
      if (colorFilter !== 'all') {
        const hasColor = item.variants.some(
          (v) => v.name.toLowerCase() === colorFilter.toLowerCase()
        );
        if (!hasColor) return false;
      }

      // 5. Stock Availability Filter
      if (stockFilter === 'out-of-stock' && !item.isOutOfStock) return false;
      if (stockFilter === 'low-stock' && !item.hasLowStock) return false;
      if (stockFilter === 'in-stock' && item.isOutOfStock) return false;

      // 6. Price Range Filter
      if (priceFilter !== 'all') {
        const prices = item.variants.map((v) => v.price);
        const matchesRange = prices.some((price) => {
          if (priceFilter === 'under-500') return price < 500;
          if (priceFilter === '500-999') return price >= 500 && price <= 999;
          if (priceFilter === '1000-1999') return price >= 1000 && price <= 1999;
          if (priceFilter === '2000-plus') return price >= 2000;
          return true;
        });
        if (!matchesRange) return false;
      }

      // 7. Badge Filter
      if (badgeFilter === 'launch' && !(p.isNewLaunch || p.isNewArrival)) return false;
      if (badgeFilter === 'best' && !p.isBestseller) return false;
      if (badgeFilter === 'festive' && !p.isFestive) return false;

      return true;
    });
  }, [
    groupedProducts,
    catalogCategoryFilter,
    searchQuery,
    statusFilter,
    colorFilter,
    stockFilter,
    priceFilter,
    badgeFilter,
    matchesCategory,
  ]);

  // Reset pagination whenever filters/search/category/pageSize change
  useEffect(() => {
    setCurrentPage(1);
  }, [
    catalogCategoryFilter,
    searchQuery,
    statusFilter,
    colorFilter,
    stockFilter,
    priceFilter,
    badgeFilter,
    pageSize,
  ]);

  // Pagination slice
  const totalPages = Math.max(1, Math.ceil(filteredGroupedProducts.length / pageSize));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const paginatedProducts = useMemo(() => {
    const start = (safeCurrentPage - 1) * pageSize;
    return filteredGroupedProducts.slice(start, start + pageSize);
  }, [filteredGroupedProducts, safeCurrentPage, pageSize]);

  // Active extra filter count
  const activeFilterCount =
    (statusFilter !== 'all' ? 1 : 0) +
    (colorFilter !== 'all' ? 1 : 0) +
    (stockFilter !== 'all' ? 1 : 0) +
    (priceFilter !== 'all' ? 1 : 0) +
    (badgeFilter !== 'all' ? 1 : 0);

  const resetAllFilters = () => {
    setStatusFilter('all');
    setColorFilter('all');
    setStockFilter('all');
    setPriceFilter('all');
    setBadgeFilter('all');
    setSearchQuery('');
  };

  // Parent Expand / Collapse (Collapsing parent also collapses any open color inside it)
  const toggleParentExpand = (productId: string) => {
    setExpandedProductIds((prev) => {
      const isExpanded = prev.includes(productId);
      if (isExpanded) {
        setExpandedColorByProduct((colorMap) => {
          const next = { ...colorMap };
          delete next[productId];
          return next;
        });
        return prev.filter((id) => id !== productId);
      }
      return [...prev, productId];
    });
  };

  // Single Color Expand inside a Parent (Strictly 1 color expanded per parent at a time)
  const toggleColorExpand = (productId: string, colorIndex: number) => {
    setExpandedColorByProduct((prev) => ({
      ...prev,
      [productId]: prev[productId] === colorIndex ? null : colorIndex,
    }));
  };

  // Copy SKU handler
  const handleCopySku = async (sku: string, e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(sku);
      setCopiedSku(sku);
      onShowFeedback(`Copied SKU: ${sku}`, 'success');
      setTimeout(() => setCopiedSku((curr) => (curr === sku ? null : curr)), 2000);
    } catch {
      onShowFeedback(`SKU: ${sku}`, 'success');
    }
  };

  // CSV Export (Exports currently filtered styles, or selected styles when `selectedOnly` is true)
  const handleExportCsv = (selectedOnly = false) => {
    const sourceItems = selectedOnly
      ? filteredGroupedProducts.filter((g) => effectiveSelectedProductIds.includes(g.product.id))
      : filteredGroupedProducts;

    if (sourceItems.length === 0) {
      onShowFeedback('No matching catalog records available to export.', 'error');
      return;
    }

    const headers = [
      'Parent Product ID',
      'Product Name',
      'Status',
      'Badges',
      'Category',
      'Subcategory',
      'Parent SKU',
      'From Price (INR)',
      'Color Name',
      'Variant SKU',
      'Photos Count',
      'Selling Price (INR)',
      'MRP (INR)',
      'Discount (%)',
      'Color Total Stock',
      'Size-wise Stock',
    ];

    const rows: string[] = [headers.map(escapeCsvCell).join(',')];

    sourceItems.forEach((group) => {
      const p = group.product;
      const badges = [
        p.isNewLaunch || p.isNewArrival ? 'Launch' : '',
        p.isBestseller ? 'Best' : '',
        p.isFestive ? 'Festive' : '',
        p.offerTag || '',
      ]
        .filter(Boolean)
        .join(' | ');

      group.variants.forEach((variant) => {
        const sizeBreakdown = variant.sizeEntries
          .map((s) => `${s.size}:${s.stock}`)
          .join(' | ');

        rows.push(
          [
            p.id,
            p.name,
            group.isPublished ? 'Active' : 'Inactive',
            badges,
            p.category || '',
            p.subcategory || '',
            group.parentSku,
            group.fromPrice,
            variant.name,
            variant.sku,
            variant.photoCount,
            variant.price,
            variant.mrp,
            variant.discountPercent,
            variant.totalStock,
            sizeBreakdown,
          ]
            .map(escapeCsvCell)
            .join(',')
        );
      });
    });

    const blob = new Blob(['\uFEFF' + rows.join('\r\n')], {
      type: 'text/csv;charset=utf-8;',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const dateStamp = new Date().toISOString().slice(0, 10);
    const scopeLabel = selectedOnly
      ? 'selected'
      : catalogCategoryFilter === 'all'
      ? 'all'
      : catalogCategoryFilter.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    link.href = url;
    link.download = `redmode-catalog-${scopeLabel}-${dateStamp}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);

    onShowFeedback(
      `Exported ${sourceItems.length} ${sourceItems.length === 1 ? 'style' : 'styles'} (${
        rows.length - 1
      } color variants) to CSV.`,
      'success'
    );
  };

  // Delete Single Color Variation safely (updates colorOptions & recalculates parent stock cleanly)
  const handleConfirmDeleteColorVariant = () => {
    if (!colorVariantToDelete) return;
    const { product, variant } = colorVariantToDelete;
    const existingColors = product.colorOptions || [];

    if (existingColors.length <= 1) {
      onDeleteProduct(product.id);
      setSelectedProductIds((prev) => prev.filter((id) => id !== product.id));
      setSelectedVariantKeys((prev) => prev.filter((k) => !k.startsWith(`${product.id}::`)));
      setColorVariantToDelete(null);
      onShowFeedback(`Deleted product "${product.name}".`, 'success');
      return;
    }

    const updatedColors = existingColors.filter((_, idx) => idx !== variant.colorIndex);
    const recalculatedStockBySize: Record<string, number> = {};
    updatedColors.forEach((c) => {
      Object.entries(c.stockBySize || {}).forEach(([sz, qty]) => {
        recalculatedStockBySize[sz] =
          (recalculatedStockBySize[sz] || 0) + Math.max(0, Number(qty) || 0);
      });
    });

    const totalRemainingStock = Object.values(recalculatedStockBySize).reduce<number>(
      (acc, q) => acc + q,
      0
    );
    const nextMainImage =
      updatedColors[0]?.image || updatedColors[0]?.images?.[0] || product.mainImage;

    onUpdateProduct(product.id, {
      colorOptions: updatedColors,
      stockBySize: recalculatedStockBySize,
      inStock: totalRemainingStock > 0,
      mainImage: nextMainImage,
    });

    setExpandedColorByProduct((prev) => ({ ...prev, [product.id]: null }));
    setSelectedVariantKeys((prev) => prev.filter((k) => !k.startsWith(`${product.id}::`)));
    setColorVariantToDelete(null);
    onShowFeedback(`Deleted "${variant.name}" variation from "${product.name}".`, 'success');
  };

  // Selection Helpers
  const allFilteredProductIds = useMemo(
    () => filteredGroupedProducts.map((g) => g.product.id),
    [filteredGroupedProducts]
  );

  const isAllFilteredSelected =
    allFilteredProductIds.length > 0 &&
    allFilteredProductIds.every((id) => selectedProductIds.includes(id));

  const toggleSelectAllFiltered = () => {
    if (isAllFilteredSelected) {
      setSelectedProductIds((prev) => prev.filter((id) => !allFilteredProductIds.includes(id)));
    } else {
      setSelectedProductIds((prev) => Array.from(new Set([...prev, ...allFilteredProductIds])));
    }
  };

  const toggleSelectParent = (productId: string) => {
    setSelectedProductIds((prev) =>
      prev.includes(productId) ? prev.filter((id) => id !== productId) : [...prev, productId]
    );
  };

  const toggleSelectVariant = (productId: string, colorIndex: number) => {
    const key = `${productId}::${colorIndex}`;
    setSelectedVariantKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  const clearAllSelections = () => {
    setSelectedProductIds([]);
    setSelectedVariantKeys([]);
  };

  const effectiveSelectedProductIds = useMemo(() => {
    const fromVariants = selectedVariantKeys.map((k) => k.split('::')[0]);
    return Array.from(new Set([...selectedProductIds, ...fromVariants]));
  }, [selectedProductIds, selectedVariantKeys]);

  const totalSelectionCount = selectedProductIds.length + selectedVariantKeys.length;

  // Bulk Action Handlers
  const handleBulkActivate = () => {
    if (effectiveSelectedProductIds.length === 0) return;
    effectiveSelectedProductIds.forEach((id) => {
      onUpdateProduct(id, { published: true, inactiveRowKeys: [] });
    });
    onShowFeedback(
      `Activated ${effectiveSelectedProductIds.length} selected ${
        effectiveSelectedProductIds.length === 1 ? 'product' : 'products'
      }.`,
      'success'
    );
  };

  const handleBulkDeactivate = () => {
    if (effectiveSelectedProductIds.length === 0) return;
    effectiveSelectedProductIds.forEach((id) => {
      onUpdateProduct(id, { published: false });
    });
    onShowFeedback(
      `Deactivated ${effectiveSelectedProductIds.length} selected ${
        effectiveSelectedProductIds.length === 1 ? 'product' : 'products'
      }.`,
      'success'
    );
  };

  const handleBulkTag = (tagKey: 'isNewLaunch' | 'isBestseller' | 'isFestive', value: boolean) => {
    if (effectiveSelectedProductIds.length === 0) return;
    effectiveSelectedProductIds.forEach((id) => {
      if (tagKey === 'isNewLaunch') {
        onUpdateProduct(id, { isNewLaunch: value, isNewArrival: value });
      } else {
        onUpdateProduct(id, { [tagKey]: value });
      }
    });
    const label =
      tagKey === 'isNewLaunch' ? 'Launch' : tagKey === 'isBestseller' ? 'Best' : 'Festive';
    onShowFeedback(
      `Updated "${label}" badge on ${effectiveSelectedProductIds.length} ${
        effectiveSelectedProductIds.length === 1 ? 'product' : 'products'
      }.`,
      'success'
    );
  };

  const handleBulkMoveCategory = (newCat: string) => {
    if (!newCat || effectiveSelectedProductIds.length === 0) return;
    effectiveSelectedProductIds.forEach((id) => {
      onUpdateProduct(id, { category: newCat });
    });
    onShowFeedback(
      `Moved ${effectiveSelectedProductIds.length} ${
        effectiveSelectedProductIds.length === 1 ? 'product' : 'products'
      } to ${newCat}.`,
      'success'
    );
    clearAllSelections();
  };

  const handleConfirmBulkDeleteProducts = () => {
    const count = effectiveSelectedProductIds.length;
    effectiveSelectedProductIds.forEach((id) => onDeleteProduct(id));
    clearAllSelections();
    setShowBulkDeleteModal(false);
    onShowFeedback(
      `Deleted ${count} ${count === 1 ? 'product' : 'products'} from catalog.`,
      'success'
    );
  };

  const handleConfirmBulkDeleteVariants = () => {
    const byProduct = new Map<string, Set<number>>();
    selectedVariantKeys.forEach((key) => {
      const [prodId, idxStr] = key.split('::');
      const idx = Number(idxStr);
      if (!Number.isNaN(idx)) {
        if (!byProduct.has(prodId)) byProduct.set(prodId, new Set());
        byProduct.get(prodId)!.add(idx);
      }
    });

    let deletedVariants = 0;
    let deletedProducts = 0;

    byProduct.forEach((indices, prodId) => {
      const prod = products.find((p) => p.id === prodId);
      if (!prod) return;
      const cols = prod.colorOptions || [];
      if (cols.length <= 1 || indices.size >= cols.length) {
        onDeleteProduct(prodId);
        deletedProducts++;
      } else {
        const remaining = cols.filter((_, i) => !indices.has(i));
        const stockBySize: Record<string, number> = {};
        remaining.forEach((c) => {
          Object.entries(c.stockBySize || {}).forEach(([sz, q]) => {
            stockBySize[sz] = (stockBySize[sz] || 0) + Math.max(0, Number(q) || 0);
          });
        });
        const totalStock = Object.values(stockBySize).reduce<number>((a, b) => a + b, 0);
        onUpdateProduct(prodId, {
          colorOptions: remaining,
          stockBySize,
          inStock: totalStock > 0,
          mainImage: remaining[0]?.image || remaining[0]?.images?.[0] || prod.mainImage,
        });
        deletedVariants += indices.size;
      }
    });

    setExpandedColorByProduct({});
    setSelectedVariantKeys([]);
    setShowBulkVariantDeleteModal(false);
    onShowFeedback(
      deletedProducts > 0 && deletedVariants > 0
        ? `Removed ${deletedVariants} color variation(s) and ${deletedProducts} product(s).`
        : deletedProducts > 0
        ? `Deleted ${deletedProducts} product(s).`
        : `Removed ${deletedVariants} color variation(s).`,
      'success'
    );
  };

  return (
    <div className="max-w-[1060px] mx-auto w-full space-y-4">
      {/* Click-outside overlay for popovers */}
      {(isFilterOpen || openMoreMenuKey) && (
        <div
          className="fixed inset-0 z-30"
          onClick={() => {
            setIsFilterOpen(false);
            setOpenMoreMenuKey(null);
          }}
          aria-hidden="true"
        />
      )}

      {/* 1. COMPACT PAGE HEADER */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-lg sm:text-xl font-semibold text-slate-900 tracking-tight">
            Product Catalog &amp; Inventory
          </h2>
          <p className="text-xs text-slate-500 mt-0.5">
            Organize listings by category, manage color and size variations, and update live prices.
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto shrink-0">
          <PermissionGuard user={currentAdminUser} permission="manage_categories">
            <button
              type="button"
              onClick={onOpenCategoriesAndBanners}
              className="px-3.5 py-2 bg-white border border-slate-200 hover:border-slate-300 hover:bg-slate-50 text-slate-800 text-xs font-medium rounded-lg transition inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Layers className="w-3.5 h-3.5 text-slate-600" />
              <span>Categories &amp; Banners</span>
            </button>
          </PermissionGuard>
          <PermissionGuard user={currentAdminUser} permission="add_product">
            <button
              type="button"
              onClick={onOpenAddProduct}
              className="px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white text-xs font-medium rounded-lg transition inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Product</span>
            </button>
          </PermissionGuard>
        </div>
      </div>

      {/* Existing Listing Admin Activity Monitor */}
      {(currentAdminUser.role === 'Listing Admin' ||
        currentAdminUser.role === 'Listing + Label Admin') && (
        <StaffActivityMonitor
          mode="role_dashboard"
          targetRole="Listing + Label Admin"
          title={`${currentAdminUser.role} — Catalog Activity Monitor`}
        />
      )}

      {/* 2. CATEGORY NAVIGATION (Compact Single Horizontal Row) */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 scrollbar-none">
        <button
          type="button"
          onClick={() => setCatalogCategoryFilter('all')}
          className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition cursor-pointer border inline-flex items-center gap-1.5 ${
            catalogCategoryFilter === 'all'
              ? 'bg-slate-900 text-white border-slate-900'
              : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300 hover:bg-slate-50'
          }`}
        >
          <span>All Categories</span>
          <span
            className={`text-[11px] tabular-nums ${
              catalogCategoryFilter === 'all' ? 'text-slate-300' : 'text-slate-400'
            }`}
          >
            {products.length}
          </span>
        </button>

        {categories.map((cat) => {
          const catKey = cat.name.toLowerCase();
          const isSelected = catalogCategoryFilter === catKey;
          const count = products.filter(
            (p) =>
              matchesCategory(p, catKey) ||
              (cat.slug && (p.category || '').toLowerCase() === cat.slug.toLowerCase())
          ).length;

          return (
            <button
              key={cat.id}
              type="button"
              onClick={() => setCatalogCategoryFilter(catKey)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition cursor-pointer border inline-flex items-center gap-1.5 ${
                isSelected
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300 hover:bg-slate-50'
              }`}
            >
              <span>{cat.name}</span>
              <span
                className={`text-[11px] tabular-nums ${
                  isSelected ? 'text-slate-300' : 'text-slate-400'
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* 3. MAIN CATALOG CONTAINER (Toolbar + Bulk Actions + Grouped Styles List + Pagination) */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-visible">
        {/* SINGLE COMPACT SEARCH & LISTING TOOLBAR */}
        <div className="px-4 py-2.5 border-b border-slate-200/80 flex flex-col md:flex-row items-stretch md:items-center justify-between gap-2.5 bg-slate-50/50 rounded-t-xl">
          {/* Left: Search */}
          <div className="relative flex-1 max-w-sm">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search product name, color, SKU..."
              className="w-full pl-8 pr-7 py-1.5 bg-white border border-slate-200 rounded-lg text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-900 transition"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5 cursor-pointer"
                aria-label="Clear search"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Right: Total Style Count · Filters · Export · Select All */}
          <div className="flex flex-wrap items-center gap-2 relative z-40">
            <span className="text-xs text-slate-500 tabular-nums mr-1 whitespace-nowrap">
              {filteredGroupedProducts.length}{' '}
              {filteredGroupedProducts.length === 1 ? 'style' : 'styles'}
            </span>

            {/* Filter Popover */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setIsFilterOpen((prev) => !prev)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs font-medium transition cursor-pointer whitespace-nowrap ${
                  activeFilterCount > 0 || isFilterOpen
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>Filters</span>
                {activeFilterCount > 0 && (
                  <span className="px-1.5 rounded bg-white/20 text-[10px] font-semibold tabular-nums">
                    {activeFilterCount}
                  </span>
                )}
                <ChevronDown className="w-3 h-3 opacity-60" />
              </button>

              {isFilterOpen && (
                <div className="absolute right-0 mt-1.5 w-72 bg-white rounded-xl border border-slate-200 shadow-lg p-3.5 z-50 space-y-3">
                  <div className="flex items-center justify-between pb-2 border-b border-slate-100">
                    <span className="text-xs font-semibold text-slate-900">Filter Catalog</span>
                    {activeFilterCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setStatusFilter('all');
                          setColorFilter('all');
                          setStockFilter('all');
                          setPriceFilter('all');
                          setBadgeFilter('all');
                        }}
                        className="text-[11px] font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>

                  {/* Product Status */}
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">
                      Product Status
                    </label>
                    <select
                      value={statusFilter}
                      onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
                      className="w-full text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-slate-900"
                    >
                      <option value="all">All Statuses</option>
                      <option value="active">Active Only</option>
                      <option value="inactive">Inactive Only</option>
                    </select>
                  </div>

                  {/* Color Filter */}
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">
                      Color
                    </label>
                    <select
                      value={colorFilter}
                      onChange={(e) => setColorFilter(e.target.value)}
                      className="w-full text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-slate-900"
                    >
                      <option value="all">All Colors ({availableColors.length})</option>
                      {availableColors.map((c) => (
                        <option key={c.name} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  {/* Stock Availability */}
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">
                      Stock Availability
                    </label>
                    <select
                      value={stockFilter}
                      onChange={(e) => setStockFilter(e.target.value as typeof stockFilter)}
                      className="w-full text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-slate-900"
                    >
                      <option value="all">All Stock Levels</option>
                      <option value="in-stock">In Stock</option>
                      <option value="low-stock">Low Stock (&lt; 10 units)</option>
                      <option value="out-of-stock">Out of Stock (0 units)</option>
                    </select>
                  </div>

                  {/* Price Range */}
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">
                      Price Range
                    </label>
                    <select
                      value={priceFilter}
                      onChange={(e) => setPriceFilter(e.target.value as typeof priceFilter)}
                      className="w-full text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-slate-900"
                    >
                      <option value="all">All Prices</option>
                      <option value="under-500">Under ₹500</option>
                      <option value="500-999">₹500 – ₹999</option>
                      <option value="1000-1999">₹1,000 – ₹1,999</option>
                      <option value="2000-plus">₹2,000 &amp; above</option>
                    </select>
                  </div>

                  {/* Badges / Tags */}
                  <div>
                    <label className="text-[11px] font-medium text-slate-500 block mb-1">
                      Merchandising Tag
                    </label>
                    <select
                      value={badgeFilter}
                      onChange={(e) => setBadgeFilter(e.target.value as typeof badgeFilter)}
                      className="w-full text-xs bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-800 focus:outline-none focus:border-slate-900"
                    >
                      <option value="all">All Tags</option>
                      <option value="launch">New Launch</option>
                      <option value="best">Bestseller</option>
                      <option value="festive">Festive</option>
                    </select>
                  </div>

                  <div className="pt-2 border-t border-slate-100 flex justify-end">
                    <button
                      type="button"
                      onClick={() => setIsFilterOpen(false)}
                      className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-medium cursor-pointer"
                    >
                      Done
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Export CSV (Filtered) */}
            <button
              type="button"
              onClick={() => handleExportCsv(false)}
              disabled={filteredGroupedProducts.length === 0}
              title="Export filtered catalog listings as CSV"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 transition cursor-pointer disabled:opacity-40 whitespace-nowrap"
            >
              <Download className="w-3.5 h-3.5 text-slate-500" />
              <span>Export</span>
            </button>

            {/* Select All */}
            <button
              type="button"
              onClick={toggleSelectAllFiltered}
              disabled={filteredGroupedProducts.length === 0}
              className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-700 transition cursor-pointer disabled:opacity-40 whitespace-nowrap"
            >
              {isAllFilteredSelected ? 'Deselect All' : 'Select All'}
            </button>
          </div>
        </div>

        {/* Active Filter Summary Strip (Only visible when extra filters are applied) */}
        {activeFilterCount > 0 && (
          <div className="px-4 py-2 border-b border-slate-100 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-slate-600">
              <span className="text-[11px] text-slate-400">Active filters:</span>
              {statusFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setStatusFilter('all')}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:text-slate-950 cursor-pointer"
                >
                  <span>Status: {statusFilter === 'active' ? 'Active' : 'Inactive'}</span>
                  <X className="w-3 h-3 text-slate-400" />
                </button>
              )}
              {colorFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setColorFilter('all')}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:text-slate-950 cursor-pointer"
                >
                  <span>Color: {colorFilter}</span>
                  <X className="w-3 h-3 text-slate-400" />
                </button>
              )}
              {stockFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setStockFilter('all')}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:text-slate-950 cursor-pointer"
                >
                  <span>
                    Stock:{' '}
                    {stockFilter === 'in-stock'
                      ? 'In Stock'
                      : stockFilter === 'low-stock'
                      ? 'Low Stock'
                      : 'Out of Stock'}
                  </span>
                  <X className="w-3 h-3 text-slate-400" />
                </button>
              )}
              {priceFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setPriceFilter('all')}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:text-slate-950 cursor-pointer"
                >
                  <span>
                    Price:{' '}
                    {priceFilter === 'under-500'
                      ? 'Under ₹500'
                      : priceFilter === '500-999'
                      ? '₹500 – ₹999'
                      : priceFilter === '1000-1999'
                      ? '₹1,000 – ₹1,999'
                      : '₹2,000+'}
                  </span>
                  <X className="w-3 h-3 text-slate-400" />
                </button>
              )}
              {badgeFilter !== 'all' && (
                <button
                  type="button"
                  onClick={() => setBadgeFilter('all')}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-700 hover:text-slate-950 cursor-pointer"
                >
                  <span>
                    Tag:{' '}
                    {badgeFilter === 'launch'
                      ? 'Launch'
                      : badgeFilter === 'best'
                      ? 'Best'
                      : 'Festive'}
                  </span>
                  <X className="w-3 h-3 text-slate-400" />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={resetAllFilters}
              className="text-[11px] font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 cursor-pointer"
            >
              Clear all
            </button>
          </div>
        )}

        {/* CONTEXTUAL BULK ACTIONS BAR (Only when 1+ products or variants are selected) */}
        {totalSelectionCount > 0 && (
          <div className="px-4 py-2.5 bg-slate-900 text-white border-b border-slate-800 flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="font-medium tabular-nums">
                {selectedProductIds.length > 0 && (
                  <>
                    {selectedProductIds.length}{' '}
                    {selectedProductIds.length === 1 ? 'Product' : 'Products'}
                  </>
                )}
                {selectedProductIds.length > 0 && selectedVariantKeys.length > 0 && ' · '}
                {selectedVariantKeys.length > 0 && (
                  <>
                    {selectedVariantKeys.length}{' '}
                    {selectedVariantKeys.length === 1 ? 'Color Variant' : 'Color Variants'}
                  </>
                )}{' '}
                selected
              </span>
              <button
                type="button"
                onClick={clearAllSelections}
                className="text-[11px] text-slate-300 hover:text-white underline underline-offset-2 cursor-pointer"
              >
                Clear
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleBulkActivate}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
              >
                <Check className="w-3 h-3 text-emerald-400" />
                <span>Activate</span>
              </button>

              <button
                type="button"
                onClick={handleBulkDeactivate}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 rounded-md text-[11px] font-medium transition cursor-pointer"
              >
                Deactivate
              </button>

              <div className="inline-flex items-center gap-1 bg-slate-800 px-2 py-1 rounded-md border border-slate-700">
                <span className="text-[10px] text-slate-400">Move:</span>
                <select
                  defaultValue=""
                  onChange={(e) => {
                    if (e.target.value) {
                      handleBulkMoveCategory(e.target.value);
                      e.target.value = '';
                    }
                  }}
                  className="bg-transparent text-white text-[11px] font-medium outline-none cursor-pointer"
                >
                  <option value="" disabled className="bg-slate-900">
                    Category...
                  </option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.name} className="bg-slate-900">
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>

              <button
                type="button"
                onClick={() => handleBulkTag('isNewLaunch', true)}
                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-md text-[11px] font-medium transition cursor-pointer"
              >
                Launch
              </button>
              <button
                type="button"
                onClick={() => handleBulkTag('isBestseller', true)}
                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-md text-[11px] font-medium transition cursor-pointer"
              >
                Best
              </button>
              <button
                type="button"
                onClick={() => handleBulkTag('isFestive', true)}
                className="px-2 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-md text-[11px] font-medium transition cursor-pointer"
              >
                Festive
              </button>

              <button
                type="button"
                onClick={() => handleExportCsv(true)}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
              >
                <Download className="w-3 h-3" />
                <span>Export CSV</span>
              </button>

              {can('delete_product') &&
                selectedVariantKeys.length > 0 &&
                selectedProductIds.length === 0 && (
                  <button
                    type="button"
                    onClick={() => setShowBulkVariantDeleteModal(true)}
                    className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>Delete Variants ({selectedVariantKeys.length})</span>
                  </button>
                )}

              {can('delete_product') && selectedProductIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setShowBulkDeleteModal(true)}
                  className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 text-white rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Delete ({effectiveSelectedProductIds.length})</span>
                </button>
              )}
            </div>
          </div>
        )}

        {/* 4. LEVEL ONE — PARENT PRODUCT LISTING (COLLAPSED BY DEFAULT) */}
        {filteredGroupedProducts.length === 0 ? (
          <div className="py-14 px-4 text-center space-y-2.5">
            <div className="w-10 h-10 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center mx-auto">
              <Layers className="w-5 h-5" />
            </div>
            <h3 className="text-sm font-semibold text-slate-800">No products found</h3>
            <p className="text-xs text-slate-500 max-w-sm mx-auto">
              {searchQuery || activeFilterCount > 0 || catalogCategoryFilter !== 'all'
                ? 'Try clearing your search or filter selections to view more styles.'
                : 'Add your first product to start building your catalog.'}
            </p>
            <div className="pt-1 flex items-center justify-center gap-2">
              {(searchQuery || activeFilterCount > 0 || catalogCategoryFilter !== 'all') && (
                <button
                  type="button"
                  onClick={() => {
                    resetAllFilters();
                    setCatalogCategoryFilter('all');
                  }}
                  className="px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg text-xs font-medium text-slate-700 cursor-pointer"
                >
                  Reset Filters
                </button>
              )}
              {can('add_product') && (
                <button
                  type="button"
                  onClick={onOpenAddProduct}
                  className="px-3.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-medium cursor-pointer inline-flex items-center gap-1.5"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Product</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="divide-y divide-slate-200/80">
            {paginatedProducts.map((group) => {
              const { product } = group;
              const isParentExpanded = expandedProductIds.includes(product.id);
              const expandedColorIdx = expandedColorByProduct[product.id] ?? null;
              const isParentSelected = selectedProductIds.includes(product.id);

              const activeBadges: string[] = [];
              if (product.isNewLaunch || product.isNewArrival) activeBadges.push('Launch');
              if (product.isBestseller) activeBadges.push('Best');
              if (product.isFestive) activeBadges.push('Festive');
              if (product.offerTag) activeBadges.push(product.offerTag);

              return (
                <div
                  key={product.id}
                  className={isParentSelected ? 'bg-slate-50/70' : 'bg-white'}
                >
                  {/* LEVEL 1: COMPACT PARENT PRODUCT ROW */}
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={isParentExpanded}
                    onClick={() => toggleParentExpand(product.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleParentExpand(product.id);
                      }
                    }}
                    className={`group px-4 py-3.5 flex flex-col sm:flex-row sm:items-stretch justify-between gap-3 sm:gap-6 transition cursor-pointer hover:bg-slate-50/80 ${
                      !group.isPublished ? 'opacity-70' : ''
                    }`}
                  >
                    {/* LEFT + CENTRE */}
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      {/* Selection Checkbox */}
                      <div
                        className="pt-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={isParentSelected}
                          onChange={() => toggleSelectParent(product.id)}
                          aria-label={`Select ${product.name}`}
                          className="w-4 h-4 rounded border-slate-300 text-slate-900 focus:ring-slate-900 accent-slate-900 cursor-pointer"
                        />
                      </div>

                      {/* Compact Product Thumbnail */}
                      <ProductThumb
                        src={product.mainImage || group.variants[0]?.image}
                        alt={product.name}
                        className="w-[52px] h-[68px]"
                      />

                      {/* Controlled-width Product Info Block (Prevents stretched full-screen text) */}
                      <div className="min-w-0 flex-1 max-w-[560px] space-y-1">
                        {/* Line 1: Complete Product Name (Natural wrap within controlled width) */}
                        <div className="text-[14px] font-semibold text-slate-900 leading-snug break-words">
                          {product.name}
                        </div>

                        {/* Line 2: Active / Inactive · Existing Badges */}
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                          <span
                            className={`font-medium ${
                              group.isPublished ? 'text-emerald-700' : 'text-slate-400'
                            }`}
                          >
                            {group.isPublished ? 'Active' : 'Inactive'}
                          </span>
                          {activeBadges.map((badge) => (
                            <React.Fragment key={badge}>
                              <span className="text-slate-300" aria-hidden="true">
                                ·
                              </span>
                              <span className="text-slate-600 font-medium">{badge}</span>
                            </React.Fragment>
                          ))}
                        </div>

                        {/* Line 3: Color Count · Size Variant Count · Stock Status */}
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-500 tabular-nums">
                          <span>
                            {group.colorCount} {group.colorCount === 1 ? 'Color' : 'Colors'}
                          </span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span>
                            {group.totalSizeVariants}{' '}
                            {group.totalSizeVariants === 1 ? 'Size Variant' : 'Size Variants'}
                          </span>
                          <span className="text-slate-300" aria-hidden="true">
                            ·
                          </span>
                          <span
                            className={
                              group.isOutOfStock
                                ? 'text-rose-600 font-medium'
                                : group.hasLowStock
                                ? 'text-amber-600 font-medium'
                                : 'text-slate-500'
                            }
                          >
                            {group.totalStock.toLocaleString('en-IN')}{' '}
                            {group.totalStock === 1 ? 'unit' : 'units'}
                          </span>
                        </div>

                        {/* Line 4: Secondary Parent SKU */}
                        <div className="text-[11px] text-slate-400 font-mono tabular-nums">
                          Parent SKU: {group.parentSku}
                        </div>
                      </div>
                    </div>

                    {/* RIGHT: From Price (top-aligned) + Expand / Collapse (bottom-aligned) */}
                    <div className="flex sm:flex-col items-center sm:items-end justify-between pl-16 sm:pl-0 shrink-0 sm:min-w-[120px] gap-2">
                      <div className="sm:text-right">
                        <div className="text-[10px] font-medium text-slate-400 leading-none mb-0.5">
                          From Price
                        </div>
                        <div className="text-[15px] font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                          ₹{group.fromPrice.toLocaleString('en-IN')}
                        </div>
                      </div>

                      <div className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 group-hover:text-slate-900 transition whitespace-nowrap">
                        <span>{isParentExpanded ? 'Collapse' : 'Expand'}</span>
                        <ChevronDown
                          className={`w-3.5 h-3.5 transition-transform duration-150 ${
                            isParentExpanded ? 'rotate-180 text-slate-900' : 'text-slate-400'
                          }`}
                        />
                      </div>
                    </div>
                  </div>

                  {/* 5. LEVEL TWO — EXPANDABLE COLOR VARIATIONS */}
                  {isParentExpanded && (
                    <div className="border-t border-slate-100 bg-slate-50/70 px-4 sm:px-6 py-3 space-y-2">
                      {/* Compact Color Variations Sub-Header */}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-700 tabular-nums">
                          Color Variations ({group.variants.length})
                        </span>

                        <div className="flex items-center gap-3 text-[11px]">
                          {can('edit_product') && (
                            <button
                              type="button"
                              onClick={() =>
                                onEditProduct(product, product.colorOptions?.length || 0)
                              }
                              className="font-medium text-slate-700 hover:text-slate-950 cursor-pointer inline-flex items-center gap-1"
                            >
                              <Plus className="w-3 h-3" />
                              <span>Add Color</span>
                            </button>
                          )}
                          {can('edit_product') && (
                            <button
                              type="button"
                              onClick={() => onEditProduct(product, 0)}
                              className="font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
                            >
                              Edit Style
                            </button>
                          )}
                          {can('delete_product') && (
                            <button
                              type="button"
                              onClick={() => setProductToDelete(product)}
                              className="font-medium text-rose-600 hover:text-rose-800 cursor-pointer"
                            >
                              Delete Style
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Color Variation Rows List */}
                      <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-visible">
                        {group.variants.map((variant) => {
                          const isColorExpanded = expandedColorIdx === variant.colorIndex;
                          const variantKey = `${product.id}::${variant.colorIndex}`;
                          const isVariantSelected = selectedVariantKeys.includes(variantKey);
                          const isMoreOpen = openMoreMenuKey === variantKey;

                          return (
                            <div key={variantKey}>
                              {/* LEVEL 2 ROW: Color Dot + Stacked Color Name / Variant SKU | Stock + Down Arrow */}
                              <div
                                role="button"
                                tabIndex={0}
                                aria-expanded={isColorExpanded}
                                onClick={() => toggleColorExpand(product.id, variant.colorIndex)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    toggleColorExpand(product.id, variant.colorIndex);
                                  }
                                }}
                                className={`px-3.5 py-2.5 flex items-center justify-between gap-3 transition cursor-pointer ${
                                  isColorExpanded
                                    ? 'bg-slate-50'
                                    : 'bg-white hover:bg-slate-50/70'
                                }`}
                              >
                                {/* Left: Checkbox + Color Dot + Stacked Name & Variant SKU */}
                                <div className="flex items-start gap-3 min-w-0 flex-1">
                                  <div
                                    onClick={(e) => e.stopPropagation()}
                                    className="pt-0.5 shrink-0"
                                  >
                                    <input
                                      type="checkbox"
                                      checked={isVariantSelected || isParentSelected}
                                      onChange={() => {
                                        if (isParentSelected) {
                                          toggleSelectParent(product.id);
                                        } else {
                                          toggleSelectVariant(product.id, variant.colorIndex);
                                        }
                                      }}
                                      aria-label={`Select ${variant.name} variant`}
                                      className="w-3.5 h-3.5 rounded border-slate-300 text-slate-900 focus:ring-slate-900 accent-slate-900 cursor-pointer"
                                    />
                                  </div>

                                  <div className="pt-1 shrink-0">
                                    <ColorDot
                                      hex={variant.hex}
                                      isMulticolor={variant.isMulticolor}
                                      name={variant.name}
                                      sizeClass="w-3 h-3"
                                    />
                                  </div>

                                  <div className="min-w-0 flex-1">
                                    <div className="text-[13px] font-medium text-slate-900 leading-tight truncate">
                                      {variant.name}
                                    </div>
                                    <div className="text-[11px] font-mono text-slate-400 tabular-nums mt-0.5 truncate">
                                      {variant.sku}
                                    </div>
                                  </div>
                                </div>

                                {/* Right: Total Stock Quantity + Downward Expand Arrow */}
                                <div className="flex items-center gap-4 shrink-0">
                                  <span
                                    className={`text-xs font-medium tabular-nums whitespace-nowrap ${
                                      variant.totalStock === 0
                                        ? 'text-rose-600'
                                        : variant.totalStock < 10
                                        ? 'text-amber-600'
                                        : 'text-slate-700'
                                    }`}
                                  >
                                    {variant.totalStock.toLocaleString('en-IN')}{' '}
                                    {variant.totalStock === 1 ? 'unit' : 'units'}
                                  </span>

                                  <ChevronDown
                                    className={`w-4 h-4 transition-transform duration-150 ${
                                      isColorExpanded
                                        ? 'rotate-180 text-slate-900'
                                        : 'text-slate-400'
                                    }`}
                                  />
                                </div>
                              </div>

                              {/* 6. LEVEL THREE — DETAILED COLOR INFORMATION (EXACT APPROVED LAYOUT) */}
                              {isColorExpanded && (
                                <div className="border-t border-slate-200/80 bg-[#FAFAFB] px-4 sm:px-5 py-4 space-y-4">
                                  {/* TOP SECTION: Product Image + Name + Status/Badges + Parent SKU */}
                                  <div className="flex items-start gap-3.5">
                                    <ProductThumb
                                      src={variant.image || product.mainImage}
                                      alt={`${product.name} - ${variant.name}`}
                                      className="w-[64px] h-[82px]"
                                    />

                                    <div className="min-w-0 flex-1 max-w-[560px] space-y-1">
                                      <div className="text-sm font-semibold text-slate-900 leading-snug break-words">
                                        {product.name}
                                      </div>

                                      {/* Active / Inactive + Existing Product Badges (1-click toggles) */}
                                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onUpdateProduct(product.id, {
                                              published: !group.isPublished,
                                            });
                                          }}
                                          title="Click to toggle Active / Inactive status"
                                          className={`font-medium cursor-pointer transition ${
                                            group.isPublished
                                              ? 'text-emerald-700 hover:text-emerald-900'
                                              : 'text-slate-400 hover:text-slate-700'
                                          }`}
                                        >
                                          {group.isPublished ? 'Active' : 'Inactive'}
                                        </button>

                                        <span className="text-slate-300" aria-hidden="true">
                                          ·
                                        </span>

                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            const next = !(
                                              product.isNewLaunch || product.isNewArrival
                                            );
                                            onUpdateProduct(product.id, {
                                              isNewLaunch: next,
                                              isNewArrival: next,
                                            });
                                          }}
                                          title="Toggle Launch badge"
                                          className={`px-1.5 py-0.5 rounded text-[11px] font-medium transition cursor-pointer ${
                                            product.isNewLaunch || product.isNewArrival
                                              ? 'bg-slate-200/90 text-slate-900'
                                              : 'text-slate-400 hover:text-slate-700 hover:bg-slate-200/50'
                                          }`}
                                        >
                                          Launch
                                        </button>

                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onUpdateProduct(product.id, {
                                              isBestseller: !product.isBestseller,
                                            });
                                          }}
                                          title="Toggle Best badge"
                                          className={`px-1.5 py-0.5 rounded text-[11px] font-medium transition cursor-pointer ${
                                            product.isBestseller
                                              ? 'bg-slate-200/90 text-slate-900'
                                              : 'text-slate-400 hover:text-slate-700 hover:bg-slate-200/50'
                                          }`}
                                        >
                                          Best
                                        </button>

                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onUpdateProduct(product.id, {
                                              isFestive: !product.isFestive,
                                            });
                                          }}
                                          title="Toggle Festive badge"
                                          className={`px-1.5 py-0.5 rounded text-[11px] font-medium transition cursor-pointer ${
                                            product.isFestive
                                              ? 'bg-slate-200/90 text-slate-900'
                                              : 'text-slate-400 hover:text-slate-700 hover:bg-slate-200/50'
                                          }`}
                                        >
                                          Festive
                                        </button>

                                        {product.offerTag && (
                                          <>
                                            <span className="text-slate-300" aria-hidden="true">
                                              ·
                                            </span>
                                            <span className="text-[11px] font-medium text-slate-600">
                                              {product.offerTag}
                                            </span>
                                          </>
                                        )}
                                      </div>

                                      <div className="text-[11px] font-mono text-slate-400 tabular-nums">
                                        Parent SKU: {group.parentSku}
                                      </div>
                                    </div>
                                  </div>

                                  {/* MIDDLE SECTION — THREE ALIGNED COLUMNS (Color | Category | Price) */}
                                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 py-3.5 border-y border-slate-200/80">
                                    {/* COLUMN 1 — COLOR */}
                                    <div className="space-y-1">
                                      <div className="text-[11px] font-medium text-slate-400">
                                        Color
                                      </div>
                                      <div className="flex items-center gap-2">
                                        <ColorDot
                                          hex={variant.hex}
                                          isMulticolor={variant.isMulticolor}
                                          name={variant.name}
                                          sizeClass="w-3 h-3"
                                        />
                                        <span className="text-[13px] font-semibold text-slate-900">
                                          {variant.name}
                                        </span>
                                      </div>
                                      <div className="text-xs text-slate-500 tabular-nums">
                                        {variant.photoCount}{' '}
                                        {variant.photoCount === 1 ? 'photo' : 'photos'}
                                      </div>
                                    </div>

                                    {/* COLUMN 2 — CATEGORY */}
                                    <div className="space-y-1">
                                      <div className="text-[11px] font-medium text-slate-400">
                                        Category
                                      </div>
                                      <div className="text-[13px] font-semibold text-slate-900">
                                        {product.category || 'Uncategorized'}
                                      </div>
                                      {product.subcategory && (
                                        <div className="text-xs text-slate-500">
                                          {product.subcategory}
                                          {product.subSubcategory
                                            ? ` · ${product.subSubcategory}`
                                            : ''}
                                        </div>
                                      )}
                                    </div>

                                    {/* COLUMN 3 — PRICE */}
                                    <div className="space-y-1">
                                      <div className="text-[11px] font-medium text-slate-400">
                                        Price
                                      </div>
                                      <div className="text-[15px] font-semibold text-slate-900 tabular-nums">
                                        ₹{variant.price.toLocaleString('en-IN')}
                                      </div>
                                      <div className="flex items-center gap-2 text-xs tabular-nums">
                                        {variant.mrp > variant.price ? (
                                          <>
                                            <span className="text-slate-400 line-through">
                                              MRP ₹{variant.mrp.toLocaleString('en-IN')}
                                            </span>
                                            <span className="font-medium text-emerald-700">
                                              {variant.discountPercent}% OFF
                                            </span>
                                          </>
                                        ) : (
                                          <span className="text-slate-400">
                                            MRP ₹{variant.mrp.toLocaleString('en-IN')}
                                          </span>
                                        )}
                                      </div>
                                    </div>
                                  </div>

                                  {/* BOTTOM SECTION — STOCK & SIZES (Compact 3-Column Grid) */}
                                  <div className="space-y-2.5">
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-xs font-semibold text-slate-900">
                                        Stock &amp; Sizes
                                      </span>
                                      <span
                                        className={`text-xs font-medium tabular-nums ${
                                          variant.totalStock === 0
                                            ? 'text-rose-600'
                                            : variant.totalStock < 10
                                            ? 'text-amber-600'
                                            : 'text-slate-700'
                                        }`}
                                      >
                                        {variant.totalStock.toLocaleString('en-IN')}{' '}
                                        {variant.totalStock === 1 ? 'unit' : 'units'} total
                                      </span>
                                    </div>

                                    {variant.sizeEntries.length > 0 ? (
                                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 max-w-[660px]">
                                        {variant.sizeEntries.map((szEntry) => {
                                          const isZero = szEntry.stock === 0;
                                          const isLow = szEntry.stock > 0 && szEntry.stock < 10;
                                          return (
                                            <div
                                              key={szEntry.size}
                                              className={`px-3 py-1.5 rounded-md border flex items-center justify-between text-xs tabular-nums ${
                                                isZero
                                                  ? 'bg-rose-50/70 border-rose-200 text-rose-700'
                                                  : isLow
                                                  ? 'bg-amber-50/70 border-amber-200 text-amber-800'
                                                  : 'bg-white border-slate-200 text-slate-800'
                                              }`}
                                            >
                                              <span className="font-medium text-slate-600">
                                                {szEntry.size}:
                                              </span>
                                              <div className="flex items-center gap-1.5">
                                                <span className="font-semibold">
                                                  {szEntry.stock}
                                                </span>
                                                {isZero && (
                                                  <span className="text-[10px] font-medium text-rose-600">
                                                    Out
                                                  </span>
                                                )}
                                                {isLow && (
                                                  <span className="text-[10px] font-medium text-amber-700">
                                                    Low
                                                  </span>
                                                )}
                                              </div>
                                            </div>
                                          );
                                        })}
                                      </div>
                                    ) : (
                                      <div className="text-xs text-slate-500">
                                        No size inventory configured for this color.
                                      </div>
                                    )}
                                  </div>

                                  {/* FOOTER SECTION — Variant SKU + Copy SKU | Edit + More + Delete */}
                                  <div className="pt-3 border-t border-slate-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                                    <div className="flex items-center gap-2 min-w-0 flex-wrap">
                                      <span className="text-[11px] text-slate-400 shrink-0">
                                        Variant SKU:
                                      </span>
                                      <span className="font-mono text-xs font-medium text-slate-800 select-all tabular-nums">
                                        {variant.sku}
                                      </span>
                                      <button
                                        type="button"
                                        onClick={(e) => void handleCopySku(variant.sku, e)}
                                        className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-medium text-slate-700 transition cursor-pointer shrink-0"
                                        title="Copy Variant SKU"
                                      >
                                        {copiedSku === variant.sku ? (
                                          <>
                                            <CheckCircle2 className="w-3 h-3 text-emerald-600" />
                                            <span className="text-emerald-700">Copied</span>
                                          </>
                                        ) : (
                                          <>
                                            <Copy className="w-3 h-3 text-slate-500" />
                                            <span>Copy SKU</span>
                                          </>
                                        )}
                                      </button>
                                    </div>

                                    <div className="flex items-center gap-1.5 relative z-40 shrink-0">
                                      {can('edit_product') && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            onEditProduct(product, variant.colorIndex)
                                          }
                                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-medium text-slate-800 transition cursor-pointer"
                                        >
                                          <Edit2 className="w-3.5 h-3.5 text-slate-500" />
                                          <span>Edit</span>
                                        </button>
                                      )}

                                      {/* More Menu */}
                                      <div className="relative">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setOpenMoreMenuKey((curr) =>
                                              curr === variantKey ? null : variantKey
                                            );
                                          }}
                                          aria-label="More actions"
                                          className="p-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 transition cursor-pointer"
                                        >
                                          <MoreHorizontal className="w-4 h-4" />
                                        </button>

                                        {isMoreOpen && (
                                          <div className="absolute right-0 bottom-full mb-1.5 w-48 bg-white rounded-xl border border-slate-200 shadow-lg p-1 z-50 text-xs space-y-0.5">
                                            <button
                                              type="button"
                                              onClick={() => {
                                                onUpdateProduct(product.id, {
                                                  published: !group.isPublished,
                                                });
                                                setOpenMoreMenuKey(null);
                                              }}
                                              className="w-full text-left px-2.5 py-1.5 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
                                            >
                                              {group.isPublished
                                                ? 'Set Product Inactive'
                                                : 'Set Product Active'}
                                            </button>
                                            {can('edit_product') && (
                                              <button
                                                type="button"
                                                onClick={() => {
                                                  setOpenMoreMenuKey(null);
                                                  onEditProduct(
                                                    product,
                                                    product.colorOptions?.length || 0
                                                  );
                                                }}
                                                className="w-full text-left px-2.5 py-1.5 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
                                              >
                                                Add Another Color
                                              </button>
                                            )}
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                setOpenMoreMenuKey(null);
                                                void handleCopySku(group.parentSku, e);
                                              }}
                                              className="w-full text-left px-2.5 py-1.5 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
                                            >
                                              Copy Parent SKU
                                            </button>
                                            {can('delete_product') && (
                                              <>
                                                <div className="border-t border-slate-100 my-1" />
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    setOpenMoreMenuKey(null);
                                                    setProductToDelete(product);
                                                  }}
                                                  className="w-full text-left px-2.5 py-1.5 rounded-lg text-rose-600 hover:bg-rose-50 cursor-pointer"
                                                >
                                                  Delete Entire Product
                                                </button>
                                              </>
                                            )}
                                          </div>
                                        )}
                                      </div>

                                      {can('delete_product') && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            if ((product.colorOptions?.length || 0) > 1) {
                                              setColorVariantToDelete({ product, variant });
                                            } else {
                                              setProductToDelete(product);
                                            }
                                          }}
                                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-rose-50 hover:border-rose-200 text-xs font-medium text-rose-600 transition cursor-pointer"
                                          title={
                                            (product.colorOptions?.length || 0) > 1
                                              ? `Delete ${variant.name} variation`
                                              : 'Delete product'
                                          }
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                          <span>Delete</span>
                                        </button>
                                      )}
                                    </div>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* 7. PAGINATION FOOTER */}
        {filteredGroupedProducts.length > 0 && (
          <div className="px-4 py-3 border-t border-slate-200/80 flex flex-col sm:flex-row items-center justify-between gap-2.5 text-xs text-slate-500">
            <div className="flex items-center gap-3 flex-wrap">
              <span className="tabular-nums">
                Showing{' '}
                <span className="font-medium text-slate-800">
                  {(safeCurrentPage - 1) * pageSize + 1}
                </span>
                –
                <span className="font-medium text-slate-800">
                  {Math.min(safeCurrentPage * pageSize, filteredGroupedProducts.length)}
                </span>{' '}
                of{' '}
                <span className="font-medium text-slate-800">
                  {filteredGroupedProducts.length}
                </span>{' '}
                styles
              </span>

              <div className="inline-flex items-center gap-1.5">
                <span className="text-slate-400">Per page:</span>
                <select
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                  className="bg-white border border-slate-200 rounded-md px-2 py-0.5 text-xs text-slate-700 outline-none focus:border-slate-900 cursor-pointer"
                >
                  <option value={10}>10</option>
                  <option value={15}>15</option>
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                </select>
              </div>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={safeCurrentPage <= 1}
                  className="px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 disabled:opacity-40 cursor-pointer inline-flex items-center gap-1"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Previous</span>
                </button>
                <span className="px-2 py-1 text-xs font-medium text-slate-700 tabular-nums">
                  Page {safeCurrentPage} of {totalPages}
                </span>
                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  disabled={safeCurrentPage >= totalPages}
                  className="px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 disabled:opacity-40 cursor-pointer inline-flex items-center gap-1"
                >
                  <span>Next</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* CONFIRMATION MODAL: DELETE SINGLE PRODUCT */}
      {productToDelete && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-5 shadow-xl border border-slate-200 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-4 h-4" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-slate-900">Delete Product?</h3>
                <p className="text-xs text-slate-500 leading-relaxed">
                  Are you sure you want to permanently delete{' '}
                  <span className="font-medium text-slate-800">"{productToDelete.name}"</span> and
                  all its color variations? This action cannot be undone.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setProductToDelete(null)}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const name = productToDelete.name;
                  onDeleteProduct(productToDelete.id);
                  setSelectedProductIds((prev) =>
                    prev.filter((id) => id !== productToDelete.id)
                  );
                  setSelectedVariantKeys((prev) =>
                    prev.filter((k) => !k.startsWith(`${productToDelete.id}::`))
                  );
                  setProductToDelete(null);
                  onShowFeedback(`Deleted "${name}" from catalog.`, 'success');
                }}
                className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer"
              >
                Delete Product
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRMATION MODAL: DELETE SINGLE COLOR VARIATION */}
      {colorVariantToDelete && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-5 shadow-xl border border-slate-200 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-4 h-4" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-slate-900">
                  Delete Color Variation?
                </h3>
                <p className="text-xs text-slate-500 leading-relaxed">
                  Are you sure you want to remove{' '}
                  <span className="font-medium text-slate-800">
                    {colorVariantToDelete.variant.name}
                  </span>{' '}
                  (<span className="font-mono">{colorVariantToDelete.variant.sku}</span>) from{' '}
                  <span className="font-medium text-slate-800">
                    "{colorVariantToDelete.product.name}"
                  </span>
                  ? Other color variations will remain intact.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setColorVariantToDelete(null)}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteColorVariant}
                className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer"
              >
                Delete Color Variation
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRMATION MODAL: BULK DELETE PRODUCTS */}
      {showBulkDeleteModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-5 shadow-xl border border-slate-200 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-4 h-4" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-slate-900">
                  Delete {effectiveSelectedProductIds.length} Selected{' '}
                  {effectiveSelectedProductIds.length === 1 ? 'Product' : 'Products'}?
                </h3>
                <p className="text-xs text-slate-500 leading-relaxed">
                  Are you sure you want to permanently delete the selected{' '}
                  {effectiveSelectedProductIds.length === 1 ? 'product' : 'products'}? This action
                  cannot be undone.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setShowBulkDeleteModal(false)}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmBulkDeleteProducts}
                className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer"
              >
                Confirm Delete ({effectiveSelectedProductIds.length})
              </button>
            </div>
          </div>
        </div>
      )}

      {/* CONFIRMATION MODAL: BULK DELETE COLOR VARIANTS */}
      {showBulkVariantDeleteModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-md w-full p-5 shadow-xl border border-slate-200 space-y-4">
            <div className="flex items-start gap-3">
              <div className="w-9 h-9 rounded-lg bg-rose-50 text-rose-600 flex items-center justify-center shrink-0">
                <AlertTriangle className="w-4 h-4" />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-slate-900">
                  Delete {selectedVariantKeys.length} Selected Color{' '}
                  {selectedVariantKeys.length === 1 ? 'Variation' : 'Variations'}?
                </h3>
                <p className="text-xs text-slate-500 leading-relaxed">
                  Selected color variations will be permanently removed. If all colors of a product
                  are selected, that product will also be deleted.
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setShowBulkVariantDeleteModal(false)}
                className="px-3.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmBulkDeleteVariants}
                className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer"
              >
                Confirm Delete ({selectedVariantKeys.length})
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
