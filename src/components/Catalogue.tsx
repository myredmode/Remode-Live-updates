import React, { useState, useMemo, useEffect } from 'react';
import { useStore } from '../context/StoreContext';
import { ProductCard } from './ProductCard';
import { ProductGridSkeleton } from './ProductGridSkeleton';
import { expandProductsForListing } from '../utils/productVariants';
import { getCacheBustedUrl } from '../utils/cacheBuster';
import {
  SlidersHorizontal,
  ArrowUpDown,
  X,
  ChevronDown,
  ChevronLeft,
  Check,
} from 'lucide-react';

export const Catalogue: React.FC = () => {
  const {
    products,
    categories,
    selectedCategorySlug,
    setSelectedCategorySlug,
    selectedSubcategorySlug,
    setSelectedSubcategorySlug,
    subcategoriesShowcaseCategorySlug,
    setSubcategoriesShowcaseCategorySlug,
    searchQuery,
    setActiveView,
  } = useStore();

  const [priceSort, setPriceSort] = useState<'featured' | 'low-high' | 'high-low' | 'bestsellers'>('featured');
  const [selectedSizeFilter, setSelectedSizeFilter] = useState<string | null>(null);
  const [selectedColorFilter, setSelectedColorFilter] = useState<string | null>(null);
  const [selectedPriceFilter, setSelectedPriceFilter] = useState<'all' | 'under-999' | '1000-1499' | '1500-2499' | '2500-plus'>('all');
  const [inStockOnlyFilter, setInStockOnlyFilter] = useState<boolean>(false);
  const [selectedSubSubcategorySlug, setSelectedSubSubcategorySlug] = useState<string | null>(null);
  const [isFilterDrawerOpen, setIsFilterDrawerOpen] = useState(false);
  const [isSortDropdownOpen, setIsSortDropdownOpen] = useState(false);
  const [showAllSubcatProducts, setShowAllSubcatProducts] = useState(false);
  const [gridColumns, setGridColumns] = useState<2 | 4>(4);
  const [mobileGridColumns, setMobileGridColumns] = useState<1 | 2>(1);
  const [isGridLoading, setIsGridLoading] = useState<boolean>(products.length === 0);

  // If products are loaded, keep grid ready without artificial lag
  useEffect(() => {
    if (products.length > 0) {
      setIsGridLoading(false);
    }
  }, [products]);

  // Active category object if found
  const currentCategory = useMemo(() => {
    if (!selectedCategorySlug) return undefined;
    const s = selectedCategorySlug.toLowerCase();
    return categories.find(
      (c) => c.slug.toLowerCase() === s || c.name.toLowerCase() === s
    );
  }, [categories, selectedCategorySlug]);

  const isKurtiSection = useMemo(() => {
    const s = (selectedCategorySlug || '').toLowerCase();
    return s === 'kurti' || s === 'kurti-set' || s === 'kurti-sets';
  }, [selectedCategorySlug]);

  // Subcategories for active category (manageable dynamically from Admin Panel)
  // When in Kurti or Kurti Sets, surface Kurti subcategories so Kurti Sets lives seamlessly inside the Kurti section.
  const activeSubcategories = useMemo(() => {
    const sourceCategory = isKurtiSection
      ? categories.find((c) => c.slug.toLowerCase() === 'kurti' || c.name.toLowerCase() === 'kurti') || currentCategory
      : currentCategory;
    if (!sourceCategory) return [];

    if (!Array.isArray(sourceCategory.subcategories) || sourceCategory.subcategories.length === 0) {
      return [];
    }

    return sourceCategory.subcategories
      .map((s: any, idx: number) => {
        if (typeof s === 'string') {
          return {
            id: `sub-${idx}-${s.toLowerCase().replace(/\s+/g, '-')}`,
            name: s,
            slug: s.toLowerCase().replace(/\s+/g, '-'),
            imageUrl: '',
            bannerUrl: '',
            description: '',
          };
        }
        return {
          id: s.id || `sub-${idx}`,
          name: s.name || s.slug || '',
          slug: (s.slug || s.name || '').toLowerCase().replace(/\s+/g, '-'),
          imageUrl: s.imageUrl || '',
          bannerUrl: s.bannerUrl || '',
          description: s.description || '',
        };
      })
      .filter((s) => s.name && s.slug && s.slug !== 'kurti-set' && s.slug !== 'kurti-sets');
  }, [categories, currentCategory, isKurtiSection]);

  const currentSubcategory = useMemo(() => {
    if (!selectedSubcategorySlug) return undefined;
    return activeSubcategories.find(
      (sub) => sub.slug.toLowerCase() === selectedSubcategorySlug.toLowerCase()
    );
  }, [activeSubcategories, selectedSubcategorySlug]);

  // Child categories / Variety styles inside active subcategory
  const activeSubSubcategories = useMemo(() => {
    if (!currentSubcategory) return [];
    const rawChildren = (currentSubcategory as any).subcategories || (currentSubcategory as any).childCategories || [];
    if (!Array.isArray(rawChildren)) return [];
    return rawChildren
      .map((child: any) =>
        typeof child === 'string'
          ? { id: child, name: child, slug: child.toLowerCase().replace(/\s+/g, '-') }
          : {
              id: child.id || child.slug,
              name: child.name,
              slug: child.slug || child.name.toLowerCase().replace(/\s+/g, '-'),
            }
      )
      .filter((c: any) => c.name);
  }, [currentSubcategory]);

  // Showcase Banners ONLY when entering from Home Page and subcategories exist:
  // When browsing from product section/navbar, or if category has no subcategories, show products directly!
  const isBrowsingSubcategoryShowcase = Boolean(
    subcategoriesShowcaseCategorySlug &&
    selectedCategorySlug &&
    subcategoriesShowcaseCategorySlug.toLowerCase() === selectedCategorySlug.toLowerCase() &&
    activeSubcategories.length > 0 &&
    !selectedSubcategorySlug
  );

  // Filter products
  const filteredProducts = useMemo(() => {
    return products
      .filter((p) => p.published !== false)
      .filter((p) => {
        // Category filter
        if (selectedCategorySlug) {
          const catSlug = selectedCategorySlug.toLowerCase();
          const pCat = (p.category || '').toLowerCase().replace(/\s+/g, '-');
          const pSub = (p.subcategory || '').toLowerCase().replace(/\s+/g, '-');
          const pType = (p.kurtiType || p.typeStyle || '').toLowerCase().replace(/\s+/g, '-');
          const pName = (p.name || '').toLowerCase();

          let matches =
            pCat === catSlug ||
            pSub === catSlug ||
            pType === catSlug ||
            pType.includes(catSlug) ||
            pCat.includes(catSlug) ||
            catSlug.includes(pCat);

          if (!matches) {
            if (catSlug === 'short-kurti') {
              matches =
                pType.includes('short') ||
                pSub.includes('short') ||
                pName.includes('short');
            } else if (catSlug === 'long-kurti') {
              matches =
                pType.includes('long') ||
                pSub.includes('long') ||
                pName.includes('long') ||
                (p.category.toLowerCase().includes('kurti') && !pType.includes('short') && !pSub.includes('short'));
            } else if (catSlug.startsWith('tag:')) {
              const rawTag = catSlug.replace('tag:', '').trim().toLowerCase();
              const isNew = rawTag.includes('new') || rawTag.includes('launch') || rawTag.includes('arrival');
              const isBest = rawTag.includes('best') || rawTag.includes('bestseller') || rawTag.includes('hot');
              const isFest = rawTag.includes('festive') || rawTag.includes('diwali') || rawTag.includes('wedding');

              if (isNew) {
                matches = Boolean(p.isNewLaunch || p.isNewArrival || p.offerTag?.toLowerCase().includes('new') || p.offerTag?.toLowerCase().includes('launch') || true);
              } else if (isBest) {
                matches = Boolean(p.isBestseller || p.offerTag?.toLowerCase().includes('best') || (p.salesCount && p.salesCount >= 1) || (p.rating && p.rating >= 4.7));
              } else if (isFest) {
                matches = Boolean(p.isFestive || p.offerTag?.toLowerCase().includes('festive') || p.name.toLowerCase().includes('festive') || p.category.toLowerCase().includes('set') || p.subcategory?.toLowerCase().includes('festive'));
              } else {
                matches = Boolean(
                  p.offerTag?.toLowerCase().includes(rawTag) ||
                  p.tags?.some((t) => t.toLowerCase().includes(rawTag)) ||
                  p.name.toLowerCase().includes(rawTag) ||
                  p.category.toLowerCase().includes(rawTag) ||
                  p.subcategory.toLowerCase().includes(rawTag)
                );
              }
            } else if (catSlug === 'new-arrivals' || catSlug === 'new-launch') {
              matches = Boolean(p.isNewLaunch || p.isNewArrival || p.offerTag?.toLowerCase().includes('new') || p.offerTag?.toLowerCase().includes('launch') || true);
            } else if (catSlug === 'bestseller' || catSlug === 'bestsellers') {
              matches = Boolean(p.isBestseller || p.offerTag?.toLowerCase().includes('best') || (p.salesCount && p.salesCount >= 1) || (p.rating && p.rating >= 4.7));
            } else if (catSlug === 'festive' || catSlug === 'festive-collection') {
              matches = Boolean(p.isFestive || p.offerTag?.toLowerCase().includes('festive') || p.name.toLowerCase().includes('festive') || p.category.toLowerCase().includes('set'));
            } else if (catSlug === 'kurti') {
              matches =
                p.category.toLowerCase().includes('kurti') ||
                pName.includes('kurti') ||
                pSub.includes('kurti');
            } else if (catSlug === 'kurti-set' || catSlug === 'sets' || catSlug === 'kurti-sets') {
              matches =
                pCat.includes('set') ||
                pSub.includes('set') ||
                pName.includes('set') ||
                p.category.toLowerCase().includes('set');
            } else if (
              catSlug === 'trouser' ||
              catSlug === 'trousers' ||
              catSlug === 'bottom' ||
              catSlug === 'bottom-wear'
            ) {
              matches =
                p.category.toLowerCase().includes('trouser') ||
                p.category.toLowerCase().includes('bottom') ||
                pSub.includes('pant') ||
                pSub.includes('palazzo') ||
                pSub.includes('trouser') ||
                pName.includes('trouser') ||
                pName.includes('pant') ||
                pName.includes('palazzo');
            } else if (catSlug === 'jewellery' || catSlug === 'jewelry') {
              matches =
                p.category.toLowerCase().includes('jewel') ||
                pSub.includes('jewel') ||
                pName.includes('jewel') ||
                pName.includes('earring') ||
                pName.includes('necklace') ||
                pName.includes('bangle');
            } else if (
              catSlug === 'embroidered-kurti' ||
              catSlug === 'embroidery' ||
              catSlug === 'embroider'
            ) {
              matches =
                pSub.includes('embroidered') ||
                pName.includes('embroidered') ||
                pName.includes('zari') ||
                pSub.includes('chikankari') ||
                pName.includes('chikankari') ||
                p.category.toLowerCase().includes('embroidered') ||
                p.category.toLowerCase().includes('embroidery');
            }
          }

          if (!matches) return false;
        }

        // Subcategory filter
        if (selectedSubcategorySlug) {
          const sSlug = selectedSubcategorySlug.toLowerCase().replace(/\s+/g, '-');
          const pSub = (p.subcategory || '').toLowerCase().replace(/\s+/g, '-');
          const pType = (p.kurtiType || p.typeStyle || '').toLowerCase().replace(/\s+/g, '-');
          const pCat = (p.category || '').toLowerCase().replace(/\s+/g, '-');
          const pName = (p.name || '').toLowerCase();

          let matchSub =
            !pSub ||
            pSub === pCat ||
            pSub === sSlug ||
            pSub.includes(sSlug) ||
            sSlug.includes(pSub) ||
            pType === sSlug ||
            pType.includes(sSlug) ||
            pCat === sSlug ||
            pName.includes(sSlug.replace(/-/g, ' '));

          if (!matchSub) {
            if (sSlug === 'printed') {
              matchSub = pSub.includes('print') || pName.includes('print');
            } else if (sSlug === 'embroidered') {
              matchSub =
                pSub.includes('embroider') ||
                pName.includes('embroider') ||
                pSub.includes('zari') ||
                pSub.includes('chikankari') ||
                pName.includes('zari') ||
                pName.includes('chikankari');
            } else if (sSlug === 'solids' || sSlug === 'simple' || sSlug === 'classic-solids') {
              matchSub =
                pSub.includes('solid') ||
                pSub.includes('simple') ||
                pName.includes('solid') ||
                pSub.includes('short') ||
                pSub.includes('long') ||
                (!pSub.includes('print') && !pSub.includes('embroider') && !pName.includes('printed') && !pName.includes('embroidered'));
            } else if (sSlug === 'straight-fit') {
              matchSub =
                pSub.includes('straight') ||
                pSub.includes('cigarette') ||
                pSub.includes('tailored') ||
                pName.includes('straight');
            } else if (sSlug === 'regular-fit') {
              matchSub =
                pSub.includes('regular') ||
                pSub.includes('palazzo') ||
                pSub.includes('pocket') ||
                pName.includes('regular') ||
                pName.includes('palazzo');
            }
          }

          if (!matchSub) return false;
        }

        // Sub-subcategory / Variety filter
        if (selectedSubSubcategorySlug) {
          const subSubSlug = selectedSubSubcategorySlug.toLowerCase().replace(/\s+/g, '-');
          const pSubSub = ((p as any).subSubcategory || '').toLowerCase().replace(/\s+/g, '-');
          const pName = (p.name || '').toLowerCase();
          const matchSubSub =
            pSubSub === subSubSlug ||
            pSubSub.includes(subSubSlug) ||
            subSubSlug.includes(pSubSub) ||
            pName.includes(subSubSlug.replace(/-/g, ' '));
          if (!matchSubSub) return false;
        }

        // In-stock availability filter
        if (inStockOnlyFilter) {
          if (p.inStock === false) return false;
          const stockVals = Object.values(p.stockBySize || {}).map((v) => Number(v) || 0);
          if (stockVals.length > 0 && stockVals.reduce((s, c) => s + c, 0) <= 0) {
            return false;
          }
        }

        // Price range filter
        if (selectedPriceFilter !== 'all') {
          const pr = Number(p.price) || 0;
          if (selectedPriceFilter === 'under-999' && pr >= 1000) return false;
          if (selectedPriceFilter === '1000-1499' && (pr < 1000 || pr > 1499)) return false;
          if (selectedPriceFilter === '1500-2499' && (pr < 1500 || pr > 2499)) return false;
          if (selectedPriceFilter === '2500-plus' && pr < 2500) return false;
        }

        // Size filter (checks size inclusion AND available stock > 0)
        if (selectedSizeFilter) {
          const isFree =
            selectedSizeFilter.toLowerCase() === 'free size' &&
            (!p.sizes ||
              p.sizes.length === 0 ||
              p.sizes.some((s) => s.toLowerCase().includes('free')));
          const hasSizeListed = isFree || p.sizes.includes(selectedSizeFilter);
          if (!hasSizeListed) return false;
          const sizeStock =
            p.stockBySize?.[selectedSizeFilter] ??
            (isFree ? p.stockBySize?.['Free size'] : undefined);
          if (sizeStock !== undefined && Number(sizeStock) <= 0) return false;
        }

        // Color filter
        if (selectedColorFilter) {
          const hasColor =
            (p.color && p.color.toLowerCase() === selectedColorFilter.toLowerCase()) ||
            p.colorOptions?.some((c) => c.name.toLowerCase() === selectedColorFilter.toLowerCase());
          if (!hasColor) return false;
        }

        // Search query
        if (searchQuery.trim()) {
          const query = searchQuery.toLowerCase();
          const matchSearch =
            p.name.toLowerCase().includes(query) ||
            p.category.toLowerCase().includes(query) ||
            p.subcategory.toLowerCase().includes(query);
          if (!matchSearch) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (priceSort === 'low-high') return a.price - b.price;
        if (priceSort === 'high-low') return b.price - a.price;
        if (priceSort === 'bestsellers') return (b.salesCount || 0) - (a.salesCount || 0);
        // Default: Sort newest listings first
        const bTime = new Date(b.createdAt || 0).getTime() || 0;
        const aTime = new Date(a.createdAt || 0).getTime() || 0;
        if (bTime !== aTime) return bTime - aTime;
        return 0; // featured default
      });
  }, [
    products,
    selectedCategorySlug,
    selectedSubcategorySlug,
    selectedSubSubcategorySlug,
    selectedSizeFilter,
    selectedColorFilter,
    selectedPriceFilter,
    inStockOnlyFilter,
    searchQuery,
    priceSort,
  ]);

  // Expand multi-color products to display each color option separately (Rare Rabbit style)
  const listingItems = useMemo(() => {
    return expandProductsForListing(filteredProducts);
  }, [filteredProducts]);

  // Curated recommendations for editorial discovery (Section 10)
  const curatedRecommendations = useMemo(() => {
    return products
      .filter((p) => p.published !== false)
      .slice(0, 4);
  }, [products]);

  // All available sizes for filter drawer
  const allAvailableSizes = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'Free size'];

  // Available colors from active products
  const allAvailableColors = useMemo(() => {
    const set = new Set<string>();
    products.forEach((p) => {
      if (p.published === false) return;
      if (p.color && p.color.trim()) set.add(p.color.trim());
      if (Array.isArray(p.colorOptions)) {
        p.colorOptions.forEach((c) => {
          if (c?.name && c.name.trim()) set.add(c.name.trim());
        });
      }
    });
    return Array.from(set).slice(0, 12);
  }, [products]);

  const sortOptions = [
    { value: 'featured', label: 'Featured' },
    { value: 'bestsellers', label: 'Best Sellers' },
    { value: 'low-high', label: 'Price: Low to High' },
    { value: 'high-low', label: 'Price: High to Low' },
  ];

  // Helper to dynamically get image for subcategory from custom category data or real inventory photos (no Unsplash defaults)
  const getSubcategoryImage = (subSlug: string, subName: string, customImage?: string): string => {
    if (customImage && customImage.trim()) {
      return customImage.trim();
    }
    const cleanSub = subSlug.toLowerCase().replace(/\s+/g, '-');
    const cleanName = subName.toLowerCase();
    const isReal = (url?: string) =>
      Boolean(url && typeof url === 'string' && !url.includes('images.unsplash.com') && !url.startsWith('/uploads/'));

    const matchProduct = (predicate: (p: any) => boolean) => {
      const found = products.find((p) => {
        if (p.published === false) return false;
        const hasRealImg = isReal(p.mainImage) || (Array.isArray(p.images) && p.images.some(isReal));
        return hasRealImg && predicate(p);
      });
      if (!found) return '';
      if (isReal(found.mainImage)) return found.mainImage;
      return (found.images || []).find(isReal) || '';
    };

    // 1. Direct & stem match against real products in inventory (e.g. Embroidery Kurti -> Embroidered)
    const direct = matchProduct((p) => {
      const pSub = (p.subcategory || '').toLowerCase().replace(/\s+/g, '-');
      const pCat = (p.category || '').toLowerCase().replace(/\s+/g, '-');
      const pName = (p.name || '').toLowerCase();
      if (pSub === cleanSub || pSub.includes(cleanSub) || (pSub && cleanSub.includes(pSub)) || pName.includes(cleanName) || pCat === cleanSub) {
        return true;
      }
      if (cleanSub.includes('print')) return pSub.includes('print') || pName.includes('print');
      if (cleanSub.includes('embroider')) return pSub.includes('embroider') || pName.includes('embroider') || pSub.includes('zari') || pSub.includes('chikankari');
      if (cleanSub.includes('solid') || cleanSub.includes('simple')) return pSub.includes('solid') || pName.includes('solid');
      if (cleanSub.includes('straight')) return pSub.includes('straight') || pSub.includes('cigarette') || pSub.includes('tailored') || pName.includes('straight');
      if (cleanSub.includes('regular') || cleanSub.includes('palazzo')) return pSub.includes('regular') || pSub.includes('palazzo') || pName.includes('palazzo') || pName.includes('wide leg');
      return false;
    });
    if (direct) return direct;

    return '';
  };

  return (
    <div className="w-full bg-white font-sans text-zinc-900 pb-20 sm:pb-12">
      {isBrowsingSubcategoryShowcase ? (
        <section className="w-full bg-zinc-950 overflow-hidden">
          {/* Quick bar on Subcategory Showcase so customers can view All Products or All in this Category */}
          <div className="w-full bg-white border-b border-zinc-200 px-3 sm:px-6 lg:px-8 py-2.5">
            <div className="max-w-[1920px] mx-auto flex items-center justify-between gap-3">
              <span className="text-[11px] sm:text-xs font-semibold uppercase tracking-[0.18em] text-zinc-900 truncate">
                {currentCategory?.name || 'Collection'}
              </span>
              <div className="flex items-center gap-2 shrink-0 overflow-x-auto no-scrollbar">
                {currentCategory?.slug.toLowerCase() === 'kurti' && (
                  <button
                    type="button"
                    id="showcase-view-kurti-sets"
                    onClick={() => {
                      setSelectedCategorySlug('kurti-set');
                      setSelectedSubcategorySlug(null);
                      setSubcategoriesShowcaseCategorySlug(null);
                      window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
                    }}
                    className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] border border-zinc-300 text-zinc-800 hover:border-zinc-950 hover:text-black transition whitespace-nowrap cursor-pointer"
                  >
                    Kurti Sets
                  </button>
                )}
                <button
                  type="button"
                  id="showcase-view-all-category"
                  onClick={() => {
                    setSelectedSubcategorySlug(null);
                    setSubcategoriesShowcaseCategorySlug(null);
                    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
                  }}
                  className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] border border-zinc-300 text-zinc-800 hover:border-zinc-950 hover:text-black transition whitespace-nowrap cursor-pointer"
                >
                  All {currentCategory?.name || 'Styles'}
                </button>
                <button
                  type="button"
                  id="showcase-view-all-products"
                  onClick={() => {
                    setSelectedCategorySlug(null);
                    setSelectedSubcategorySlug(null);
                    setSubcategoriesShowcaseCategorySlug(null);
                    setActiveView('all-products');
                    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
                  }}
                  className="px-3 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] bg-zinc-950 text-white hover:bg-zinc-800 transition whitespace-nowrap cursor-pointer"
                >
                  All Products
                </button>
              </div>
            </div>
          </div>

          {/* 1. Mobile Subcategories (Stacked Full-Screen Banners) */}
          <div className="md:hidden w-full flex flex-col">
            {activeSubcategories.map((sub, idx) => {
              const rawSubImage = sub.imageUrl || sub.bannerUrl;
              const resolvedSubImg = getSubcategoryImage(sub.slug, sub.name, rawSubImage);
              const imageUrl = resolvedSubImg ? getCacheBustedUrl(resolvedSubImg, currentCategory?.updatedAt) : '';
              return (
                <div
                  key={`mobile-${sub.id}`}
                  id={`mobile-subcat-banner-${sub.slug}`}
                  onClick={() => {
                    setSelectedSubcategorySlug(sub.slug);
                    setSelectedSubSubcategorySlug(null);
                    setSubcategoriesShowcaseCategorySlug(null);
                    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
                  }}
                  className="relative w-full h-[52vh] min-h-[380px] overflow-hidden bg-zinc-950 cursor-pointer select-none border-b border-zinc-900/40"
                  role="button"
                  tabIndex={0}
                  aria-label={`Explore ${sub.name}`}
                >
                  {imageUrl ? (
                    <img
                      src={imageUrl}
                      alt={sub.name}
                      className="w-full h-full object-cover object-top"
                      loading={idx === 0 ? 'eager' : 'lazy'}
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-b from-zinc-900 to-black text-white p-6 text-center">
                      <img src="/assets/redmode-official-emblem.png" alt="REDMODE" className="w-16 h-16 opacity-50 mb-4 object-contain" />
                      <span className="text-xs font-semibold tracking-[0.25em] uppercase text-zinc-400">REDMODE COLLECTION</span>
                      <span className="text-2xl font-bold tracking-wider uppercase text-white mt-1">{sub.name}</span>
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/25 to-transparent pointer-events-none" />
                  <div className="absolute inset-x-0 bottom-8 px-4 text-center flex flex-col items-center justify-center pointer-events-none space-y-1">
                    <span className="text-[10px] font-semibold tracking-[0.24em] text-zinc-300 uppercase drop-shadow-md">
                      {sub.description || 'EXCLUSIVE LUXURY EDIT'}
                    </span>
                    <h2 className="text-3xl font-bold uppercase tracking-wider text-white drop-shadow-[0_2px_12px_rgba(0,0,0,0.8)]">
                      {sub.name.toUpperCase()}
                    </h2>
                    <span className="text-[10px] text-white/90 tracking-[0.18em] uppercase font-medium pt-1 underline underline-offset-4 decoration-white/60">
                      EXPLORE COLLECTION →
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 2. Desktop Subcategories Grid (Side-by-Side Vertical Split Banners) */}
          <div
            id="desktop-subcategory-banners"
            className="hidden md:grid w-full h-[calc(100vh-48px)] min-h-[600px] max-h-[920px] bg-zinc-950 overflow-hidden"
            style={{
              gridTemplateColumns: `repeat(${activeSubcategories.length}, minmax(0, 1fr))`,
            }}
          >
            {activeSubcategories.map((sub, idx) => {
              const rawSubImage = sub.imageUrl || sub.bannerUrl;
              const resolvedSubImg = getSubcategoryImage(sub.slug, sub.name, rawSubImage);
              const imageUrl = resolvedSubImg ? getCacheBustedUrl(resolvedSubImg, currentCategory?.updatedAt) : '';
              return (
                <div
                  key={`desktop-${sub.id}`}
                  id={`desktop-subcat-tile-${sub.slug}`}
                  onClick={() => {
                    setSelectedSubcategorySlug(sub.slug);
                    setSelectedSubSubcategorySlug(null);
                    setSubcategoriesShowcaseCategorySlug(null);
                    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
                  }}
                  className="relative w-full h-full overflow-hidden bg-zinc-950 cursor-pointer select-none group border-r border-zinc-900/30 last:border-r-0 transition-transform duration-200"
                  role="button"
                  tabIndex={0}
                  aria-label={`Explore ${sub.name} Collection`}
                >
                  {imageUrl ? (
                    <img
                      src={imageUrl}
                      alt={sub.name}
                      className="w-full h-full object-cover object-top transition-transform duration-700 ease-out group-hover:scale-105"
                      loading={idx === 0 ? 'eager' : 'lazy'}
                    />
                  ) : (
                    <div className="w-full h-full flex flex-col items-center justify-center bg-gradient-to-b from-zinc-900 to-black text-white p-6 text-center">
                      <img src="/assets/redmode-official-emblem.png" alt="REDMODE" className="w-14 h-14 opacity-50 mb-4 object-contain" />
                      <span className="text-xs font-semibold tracking-[0.25em] uppercase text-zinc-400">REDMODE COLLECTION</span>
                      <span className="text-lg font-bold tracking-wider uppercase text-white mt-1">{sub.name}</span>
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/15 to-transparent pointer-events-none group-hover:from-black/90 transition-all duration-300" />
                  <div className="absolute inset-x-0 bottom-8 lg:bottom-12 px-3 text-center flex flex-col items-center justify-end pointer-events-none space-y-1">
                    <span className="text-[10px] lg:text-[11px] font-semibold tracking-[0.2em] text-zinc-300 uppercase drop-shadow-sm transition-transform duration-300 group-hover:-translate-y-0.5 line-clamp-1">
                      {sub.description || 'EXCLUSIVE LUXURY EDIT'}
                    </span>
                    <h2 className="text-sm lg:text-base xl:text-lg font-bold tracking-[0.16em] uppercase text-white drop-shadow-md underline underline-offset-8 decoration-white/70 group-hover:decoration-white transition-all">
                      {sub.name.toUpperCase()}
                    </h2>
                    <span className="text-[10px] text-white/90 tracking-[0.18em] uppercase font-medium pt-1.5 opacity-80 group-hover:opacity-100 transition-opacity">
                      EXPLORE COLLECTION →
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : (
        <>
          {/* ========================================================================= */}
          {/* 2. MINIMAL FILTER & SORT TOOLBAR (PREMIUM FASHION EDITORIAL HEADER)        */}
          {/* Left: [🎚] FILTER   [⇅] SORT BY                                           */}
          {/* Center: {count} PRODUCTS                                                  */}
          {/* Right: [ ▢ ] (1-Col)   [ ◫ ] (2-Col)   [ ▦ ] (4-Col Grid)                */}
          {/* ========================================================================= */}
          <div className="w-full bg-white text-zinc-900 border-b border-zinc-200 relative z-20 shadow-2xs">
            <div className="max-w-[1920px] mx-auto px-3 sm:px-6 lg:px-8 h-11 sm:h-12 flex items-center justify-between">
              {/* Left: FILTER & SORT BY */}
              <div className="flex items-center gap-4 sm:gap-6 lg:gap-8">
                {/* FILTER BUTTON */}
                <button
                  type="button"
                  id="catalogue-filter-toggle-btn"
                  onClick={() => setIsFilterDrawerOpen(true)}
                  className="flex items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs font-semibold uppercase tracking-[0.16em] text-zinc-900 hover:text-black cursor-pointer select-none transition"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5 stroke-[1.8]" />
                  <span>FILTER</span>
                  {(selectedCategorySlug || selectedSubcategorySlug || selectedSizeFilter || selectedColorFilter) && (
                    <span className="w-1.5 h-1.5 rounded-full bg-[#E52229]" />
                  )}
                </button>

                {/* SORT BY DROPDOWN */}
                <div className="relative">
                  <button
                    type="button"
                    id="catalogue-sort-toggle-btn"
                    onClick={() => setIsSortDropdownOpen((prev) => !prev)}
                    className="flex items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs font-semibold uppercase tracking-[0.16em] text-zinc-900 hover:text-black cursor-pointer select-none transition"
                  >
                    <ArrowUpDown className="w-3.5 h-3.5 stroke-[1.8]" />
                    <span>SORT BY</span>
                  </button>

                  {/* Sort Menu Popup */}
                  {isSortDropdownOpen && (
                    <>
                      <div
                        className="fixed inset-0 z-40"
                        onClick={() => setIsSortDropdownOpen(false)}
                      />
                      <div className="absolute left-0 top-full mt-2 w-52 bg-white text-zinc-900 border border-zinc-200 shadow-xl z-50 py-1.5 text-xs animate-in fade-in zoom-in-95 duration-100">
                        {sortOptions.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() => {
                              setPriceSort(opt.value as any);
                              setIsSortDropdownOpen(false);
                            }}
                            className={`w-full text-left px-4 py-2.5 flex items-center justify-between tracking-wide transition cursor-pointer ${
                              priceSort === opt.value
                                ? 'font-bold text-black bg-zinc-50'
                                : 'text-zinc-700 hover:bg-zinc-50'
                            }`}
                          >
                            <span>{opt.label}</span>
                            {priceSort === opt.value && <Check className="w-3.5 h-3.5 text-black" />}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>

              {/* Center: Collection / Category Title (No product count/numbers per specification) */}
              <div className="text-center font-sans pointer-events-none select-none truncate max-w-[200px] sm:max-w-xs">
                {currentCategory && (
                  <span className="text-[11px] sm:text-xs font-semibold uppercase tracking-[0.18em] text-zinc-900 truncate">
                    {selectedSubcategorySlug
                      ? currentSubcategory?.name || selectedSubcategorySlug.replace(/-/g, ' ')
                      : currentCategory.name}
                  </span>
                )}
              </div>

              {/* Right: Grid Controls */}
              {/* Mobile: ONLY 2 Products View Grid Icon [ ◫ ] (Default is 1 photo single preview; clicking toggles to 2 products view) */}
              <div className="flex items-center gap-1.5 sm:gap-2.5">
                <button
                  type="button"
                  id="mobile-view-toggle-2-col"
                  onClick={() => setMobileGridColumns((prev) => (prev === 1 ? 2 : 1))}
                  className={`p-1.5 transition cursor-pointer select-none md:hidden ${
                    mobileGridColumns === 2
                      ? 'text-black'
                      : 'text-zinc-400 hover:text-zinc-700'
                  }`}
                  title={mobileGridColumns === 1 ? 'Switch to 2 Products Grid' : 'Switch to Single Product View'}
                  aria-label="2 Column View"
                >
                  <svg
                    className={`w-4 h-4 ${
                      mobileGridColumns === 2 ? 'stroke-[2]' : 'stroke-[1.3]'
                    }`}
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                  >
                    <rect x="2" y="2" width="12" height="12" rx="0.5" />
                    <line x1="8" y1="2" x2="8" y2="14" />
                  </svg>
                </button>

                {/* Desktop: 4 Columns Grid */}
                <div className="hidden md:flex items-center gap-1.5 sm:gap-2.5">
                  {/* 4 Columns on desktop (Default) */}
                  <button
                    type="button"
                    id="view-toggle-4-col"
                    onClick={() => setGridColumns(4)}
                    className="p-1.5 transition select-none text-black cursor-default"
                    title="4 Column Grid View"
                    aria-label="4 Column View"
                  >
                    <svg
                      className="w-4 h-4 sm:w-4.5 sm:h-4.5 stroke-[2]"
                      viewBox="0 0 16 16"
                      fill="none"
                      stroke="currentColor"
                    >
                      <rect x="2" y="2" width="12" height="12" rx="0.5" />
                      <line x1="8" y1="2" x2="8" y2="14" />
                      <line x1="2" y1="8" x2="14" y2="8" />
                    </svg>
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* ========================================================================= */}
          {/* 2B. SUBCATEGORY & ALL PRODUCTS QUICK FILTER BAR                           */}
          {/* Always provides direct "All Products" access alongside style filters      */}
          {/* ========================================================================= */}
          <div className="w-full bg-zinc-50/80 border-b border-zinc-200/90 py-2.5 px-3 sm:px-6 lg:px-8">
            <div className="max-w-[1920px] mx-auto flex items-center gap-2 overflow-x-auto no-scrollbar">
              <button
                type="button"
                id="catalogue-all-products-btn"
                onClick={() => {
                  setSelectedCategorySlug(null);
                  setSelectedSubcategorySlug(null);
                  setSelectedSubSubcategorySlug(null);
                  setSubcategoriesShowcaseCategorySlug(null);
                  setActiveView('all-products');
                  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
                }}
                className="px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] transition whitespace-nowrap shrink-0 cursor-pointer border border-zinc-300 bg-white text-zinc-900 hover:border-zinc-950 hover:bg-zinc-950 hover:text-white"
              >
                All Products
              </button>

              {(activeSubcategories.length > 0 || isKurtiSection) && (
                <>
                  <span className="text-zinc-300 select-none shrink-0" aria-hidden="true">|</span>
                  <button
                    type="button"
                    id="subcat-chip-all"
                    onClick={() => {
                      if (isKurtiSection) {
                        setSelectedCategorySlug('kurti');
                      }
                      setSelectedSubcategorySlug(null);
                      setSelectedSubSubcategorySlug(null);
                    }}
                    className={`px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] transition whitespace-nowrap shrink-0 cursor-pointer border ${
                      !selectedSubcategorySlug &&
                      selectedCategorySlug?.toLowerCase() !== 'kurti-set' &&
                      selectedCategorySlug?.toLowerCase() !== 'kurti-sets'
                        ? 'bg-zinc-950 text-white border-zinc-950'
                        : 'bg-white text-zinc-700 border-zinc-200 hover:border-zinc-900 hover:text-black'
                    }`}
                  >
                    All {isKurtiSection ? 'Kurti' : currentCategory?.name || 'Styles'}
                  </button>
                  {activeSubcategories.map((sub) => {
                    const isSelected =
                      selectedCategorySlug?.toLowerCase() !== 'kurti-set' &&
                      selectedCategorySlug?.toLowerCase() !== 'kurti-sets' &&
                      selectedSubcategorySlug?.toLowerCase() === sub.slug.toLowerCase();
                    return (
                      <button
                        key={sub.id}
                        type="button"
                        id={`subcat-chip-${sub.slug}`}
                        onClick={() => {
                          if (isKurtiSection) {
                            setSelectedCategorySlug('kurti');
                          }
                          setSelectedSubcategorySlug(isSelected ? null : sub.slug);
                          setSelectedSubSubcategorySlug(null);
                        }}
                        className={`px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] transition whitespace-nowrap shrink-0 cursor-pointer border ${
                          isSelected
                            ? 'bg-zinc-950 text-white border-zinc-950'
                            : 'bg-white text-zinc-700 border-zinc-200 hover:border-zinc-900 hover:text-black'
                        }`}
                      >
                        {sub.name}
                      </button>
                    );
                  })}
                  {isKurtiSection && (
                    <button
                      type="button"
                      id="subcat-chip-kurti-set"
                      onClick={() => {
                        const isKurtiSetActive =
                          selectedCategorySlug?.toLowerCase() === 'kurti-set' ||
                          selectedCategorySlug?.toLowerCase() === 'kurti-sets';
                        if (isKurtiSetActive) {
                          setSelectedCategorySlug('kurti');
                        } else {
                          setSelectedCategorySlug('kurti-set');
                        }
                        setSelectedSubcategorySlug(null);
                        setSelectedSubSubcategorySlug(null);
                      }}
                      className={`px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] transition whitespace-nowrap shrink-0 cursor-pointer border ${
                        selectedCategorySlug?.toLowerCase() === 'kurti-set' ||
                        selectedCategorySlug?.toLowerCase() === 'kurti-sets'
                          ? 'bg-zinc-950 text-white border-zinc-950'
                          : 'bg-white text-zinc-700 border-zinc-200 hover:border-zinc-900 hover:text-black'
                      }`}
                    >
                      Kurti Sets
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {/* ========================================================================= */}
          {/* 2C. SUB-SUBCATEGORY (VARIETY / CHILD STYLES) FILTER CHIPS                 */}
          {/* ========================================================================= */}
          {activeSubSubcategories.length > 0 && (
            <div className="w-full bg-zinc-100/90 border-b border-zinc-200 py-2 px-3 sm:px-6 lg:px-8">
              <div className="max-w-[1920px] mx-auto flex items-center gap-2 overflow-x-auto no-scrollbar">
                <span className="text-[9px] font-bold uppercase tracking-[0.18em] text-zinc-500 mr-1 shrink-0 select-none">
                  VARIETY:
                </span>
                <button
                  type="button"
                  id="subsubcat-chip-all"
                  onClick={() => setSelectedSubSubcategorySlug(null)}
                  className={`px-3 py-1 rounded-full text-[10px] font-semibold uppercase tracking-wider transition shrink-0 cursor-pointer ${
                    !selectedSubSubcategorySlug
                      ? 'bg-zinc-900 text-white shadow-xs'
                      : 'bg-white text-zinc-700 hover:bg-zinc-200 hover:text-black border border-zinc-300'
                  }`}
                >
                  All Varieties
                </button>
                {activeSubSubcategories.map((child: any) => {
                  const isSelected = selectedSubSubcategorySlug?.toLowerCase() === child.slug.toLowerCase();
                  return (
                    <button
                      key={child.id || child.slug}
                      type="button"
                      id={`subsubcat-chip-${child.slug}`}
                      onClick={() => setSelectedSubSubcategorySlug(isSelected ? null : child.slug)}
                      className={`px-3 py-1 rounded-full text-[10px] font-semibold uppercase tracking-wider transition shrink-0 cursor-pointer ${
                        isSelected
                          ? 'bg-zinc-900 text-white shadow-xs'
                          : 'bg-white text-zinc-700 hover:bg-zinc-200 hover:text-black border border-zinc-300'
                      }`}
                    >
                      {child.name}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* ========================================================================= */}
          {/* 3. MAIN PRODUCT FEED (PREMIUM 4-COLUMN DESKTOP / 1 OR 2-COLUMN MOBILE GRID) */}
          {/* Clean minimal spacing, identical aspect ratio portrait photography        */}
          {/* ========================================================================= */}
          <div className="w-full bg-white pt-2 sm:pt-4 pb-16">
            <div className="w-full max-w-[1920px] mx-auto px-2 sm:px-4 md:px-6 lg:px-8">
              {isGridLoading ? (
                <ProductGridSkeleton
                  count={8}
                  gridColumns={gridColumns}
                  mobileGridColumns={mobileGridColumns}
                  hideColorOptions={false}
                />
              ) : listingItems.length > 0 ? (
                <>
                  <div
                    className={`grid w-full ${
                      mobileGridColumns === 1
                        ? 'grid-cols-1 gap-y-10 sm:gap-y-12'
                        : 'grid-cols-2 gap-x-1.5 sm:gap-x-2.5 gap-y-7 sm:gap-y-8'
                    } md:grid-cols-3 lg:grid-cols-4 md:gap-x-2.5 lg:gap-x-3 md:gap-y-10 lg:gap-y-12`}
                  >
                    {listingItems.map((item, idx) => (
                      <ProductCard
                        key={item.cardKey}
                        product={item.product}
                        variantColor={item.variantColor}
                        hideColorOptions={false}
                        priority={idx < 4}
                      />
                    ))}
                  </div>

                  {/* YOU MAY ALSO LIKE (Bottom recommendations: 4 products across 4 cols on desktop) */}
                  {curatedRecommendations.length > 0 && (
                    <div className="mt-16 sm:mt-20 pt-12 border-t border-zinc-200 w-full">
                      <div className="text-center mb-8 px-4">
                        <h2 className="text-xs sm:text-sm font-bold tracking-[0.22em] text-zinc-950 uppercase">
                          YOU MAY ALSO LIKE
                        </h2>
                      </div>
                      <div
                        className={`grid w-full ${
                          mobileGridColumns === 1
                            ? 'grid-cols-1 gap-y-10'
                            : 'grid-cols-2 gap-x-1.5 gap-y-7'
                        } md:grid-cols-4 md:gap-x-2.5 lg:gap-x-3 md:gap-y-10 px-0 sm:px-2`}
                      >
                        {curatedRecommendations.slice(0, 4).map((prod) => (
                          <ProductCard key={`cat-rec-${prod.id}`} product={prod} hideColorOptions={false} />
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="py-24 text-center">
                  <h3 className="text-base font-normal uppercase tracking-widest text-zinc-800 mb-2">
                    No products found
                  </h3>
                  <p className="text-xs text-zinc-500 mb-6">
                    Try removing some filters or exploring other collections.
                  </p>
                  <button
                    onClick={() => {
                      setSelectedCategorySlug(null);
                      setSelectedSubcategorySlug(null);
                      setSelectedSizeFilter(null);
                      setSelectedColorFilter(null);
                    }}
                    className="px-8 py-3 border border-zinc-950 text-xs font-normal uppercase tracking-widest hover:bg-zinc-950 hover:text-white transition"
                  >
                    Reset Filters
                  </button>
                </div>
              )}
            </div>
          </div>
        </>
      )}

      {/* ========================================================================= */}
      {/* 5. SLIDE-OVER FILTER DRAWER (Rare Rabbit style clean sidebar drawer)       */}
      {/* ========================================================================= */}
      {isFilterDrawerOpen && (
        <div className="fixed inset-0 z-50 overflow-hidden">
          {/* Backdrop */}
          <div
            className="absolute inset-0 bg-black/40 backdrop-blur-xs animate-overlay"
            onClick={() => setIsFilterDrawerOpen(false)}
          />

          <div className="fixed inset-y-0 left-0 max-w-md w-full bg-white shadow-2xl flex flex-col z-10 animate-drawer-left">
            {/* Drawer Header */}
            <div className="h-16 px-6 border-b border-zinc-200 flex items-center justify-between">
              <span className="text-sm font-normal uppercase tracking-[0.18em] text-zinc-950">
                FILTERS
              </span>
              <button
                type="button"
                onClick={() => setIsFilterDrawerOpen(false)}
                className="p-1.5 text-zinc-500 hover:text-black transition cursor-pointer"
                title="Close"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Drawer Content */}
            <div className="flex-1 overflow-y-auto p-6 space-y-8 divide-y divide-zinc-100">
              {/* Category Filter */}
              <div className="space-y-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                  CATEGORY
                </span>
                <div className="space-y-2 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCategorySlug(null);
                      setSelectedSubcategorySlug(null);
                      setSubcategoriesShowcaseCategorySlug(null);
                      setIsFilterDrawerOpen(false);
                      setActiveView('all-products');
                    }}
                    className={`w-full text-left py-1.5 px-2 flex items-center justify-between transition cursor-pointer ${
                      !selectedCategorySlug
                        ? 'text-black font-bold bg-zinc-100'
                        : 'text-zinc-600 hover:text-black'
                    }`}
                  >
                    <span>All Products</span>
                    <span className="text-zinc-400 tabular-nums">
                      {products.filter((p) => p.published !== false).length}
                    </span>
                  </button>

                  {[...categories]
                    .filter((c) => {
                      const sl = (c.slug || '').toLowerCase();
                      return sl !== 'kurti-set' && sl !== 'kurti-sets';
                    })
                    .sort((a, b) => (a.order || 0) - (b.order || 0))
                    .map((cat) => {
                    const isKurtiCat = (cat.slug || '').toLowerCase() === 'kurti';
                    const isKurtiSetActive =
                      selectedCategorySlug?.toLowerCase() === 'kurti-set' ||
                      selectedCategorySlug?.toLowerCase() === 'kurti-sets';
                    const isSelected =
                      selectedCategorySlug === cat.slug || (isKurtiCat && isKurtiSetActive);
                    return (
                      <div key={cat.id}>
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedCategorySlug(cat.slug);
                            setSelectedSubcategorySlug(null);
                          }}
                          className={`w-full text-left py-1.5 px-2 flex items-center justify-between transition cursor-pointer ${
                            isSelected
                              ? 'text-black font-bold bg-zinc-100'
                              : 'text-zinc-700 hover:text-black'
                          }`}
                        >
                          <span>{cat.name}</span>
                        </button>

                        {/* Subcategories (with Kurti Sets nested under Kurti) */}
                        {isSelected && ((cat.subcategories && cat.subcategories.length > 0) || isKurtiCat) && (
                          <div className="pl-4 py-1 space-y-1">
                            {(cat.subcategories || [])
                              .filter((sub) => sub.slug !== 'kurti-set' && sub.slug !== 'kurti-sets')
                              .map((sub) => {
                                const isSubSelected = !isKurtiSetActive && selectedSubcategorySlug === sub.slug;
                                return (
                                  <button
                                    key={sub.id}
                                    type="button"
                                    onClick={() => {
                                      setSelectedCategorySlug(cat.slug);
                                      setSelectedSubcategorySlug(sub.slug);
                                    }}
                                    className={`w-full text-left py-1 px-2 text-[11px] transition cursor-pointer ${
                                      isSubSelected
                                        ? 'text-black font-bold'
                                        : 'text-zinc-500 hover:text-zinc-900'
                                    }`}
                                  >
                                    {sub.name}
                                  </button>
                                );
                              })}
                            {isKurtiCat && (
                              <button
                                type="button"
                                onClick={() => {
                                  setSelectedCategorySlug('kurti-set');
                                  setSelectedSubcategorySlug(null);
                                }}
                                className={`w-full text-left py-1 px-2 text-[11px] transition cursor-pointer ${
                                  isKurtiSetActive
                                    ? 'text-black font-bold'
                                    : 'text-zinc-500 hover:text-zinc-900'
                                }`}
                              >
                                Kurti Sets
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Size Filter */}
              <div className="pt-6 space-y-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                  SIZE
                </span>
                <div className="grid grid-cols-3 gap-2">
                  {allAvailableSizes.map((sz) => {
                    const isSelected = selectedSizeFilter === sz;
                    return (
                      <button
                        key={sz}
                        onClick={() => setSelectedSizeFilter(isSelected ? null : sz)}
                        className={`py-2 text-xs text-center border transition cursor-pointer ${
                          isSelected
                            ? 'border-black bg-black text-white font-medium'
                            : 'border-zinc-200 text-zinc-800 hover:border-zinc-500'
                        }`}
                      >
                        {sz}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Price Filter */}
              <div className="pt-6 space-y-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                  PRICE RANGE
                </span>
                <div className="space-y-1.5 text-xs">
                  {[
                    { id: 'all', label: 'All Prices' },
                    { id: 'under-999', label: 'Under ₹999' },
                    { id: '1000-1499', label: '₹1,000 – ₹1,499' },
                    { id: '1500-2499', label: '₹1,500 – ₹2,499' },
                    { id: '2500-plus', label: '₹2,500 & Above' },
                  ].map((range) => {
                    const active = selectedPriceFilter === range.id;
                    return (
                      <button
                        key={range.id}
                        type="button"
                        onClick={() => setSelectedPriceFilter(range.id as any)}
                        className={`w-full text-left py-1.5 px-2 flex items-center justify-between transition cursor-pointer ${
                          active
                            ? 'text-black font-bold bg-zinc-100'
                            : 'text-zinc-600 hover:text-black'
                        }`}
                      >
                        <span>{range.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Color Filter */}
              {allAvailableColors.length > 0 && (
                <div className="pt-6 space-y-3">
                  <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                    COLOR
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {allAvailableColors.map((col) => {
                      const isSelected = selectedColorFilter?.toLowerCase() === col.toLowerCase();
                      return (
                        <button
                          key={col}
                          type="button"
                          onClick={() => setSelectedColorFilter(isSelected ? null : col)}
                          className={`px-3 py-1.5 text-xs border transition cursor-pointer ${
                            isSelected
                              ? 'border-black bg-black text-white font-medium'
                              : 'border-zinc-200 text-zinc-700 hover:border-zinc-500'
                          }`}
                        >
                          {col}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Availability Filter */}
              <div className="pt-6 space-y-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                  AVAILABILITY
                </span>
                <label className="flex items-center gap-2.5 text-xs text-zinc-800 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={inStockOnlyFilter}
                    onChange={(e) => setInStockOnlyFilter(e.target.checked)}
                    className="w-4 h-4 accent-zinc-950 cursor-pointer"
                  />
                  <span>In Stock Only</span>
                </label>
              </div>
            </div>

            {/* Drawer Footer */}
            <div className="p-6 border-t border-zinc-200 bg-white grid grid-cols-2 gap-3">
              <button
                type="button"
                onClick={() => {
                  setSelectedCategorySlug(null);
                  setSelectedSubcategorySlug(null);
                  setSelectedSizeFilter(null);
                  setSelectedColorFilter(null);
                  setSelectedPriceFilter('all');
                  setInStockOnlyFilter(false);
                }}
                className="py-3 text-center border border-zinc-300 text-xs font-normal uppercase tracking-wider text-zinc-800 hover:bg-zinc-50 transition cursor-pointer"
              >
                Clear All
              </button>
              <button
                type="button"
                onClick={() => setIsFilterDrawerOpen(false)}
                className="py-3 text-center bg-black text-white text-xs font-normal uppercase tracking-wider hover:bg-zinc-800 transition"
              >
                Apply Filters
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
