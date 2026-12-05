import React, { useState, useMemo, useEffect } from 'react';
import { useStore } from '../context/StoreContext';
import { ProductCard } from './ProductCard';
import { ProductGridSkeleton } from './ProductGridSkeleton';
import { expandProductsForListing } from '../utils/productVariants';
import {
  SlidersHorizontal,
  ArrowUpDown,
  X,
  Check,
  Search,
} from 'lucide-react';

export const AllProductsPage: React.FC = () => {
  const {
    products,
    categories,
    setActiveView,
    setSelectedCategorySlug,
    setSelectedSubcategorySlug,
    setSubcategoriesShowcaseCategorySlug,
  } = useStore();

  const [activeCategoryFilter, setActiveCategoryFilter] = useState<string | null>(null);
  const [activeSubcategoryFilter, setActiveSubcategoryFilter] = useState<string | null>(null);
  const [localSearch, setLocalSearch] = useState('');
  const [priceSort, setPriceSort] = useState<'featured' | 'low-high' | 'high-low' | 'bestsellers'>('featured');
  const [selectedSizeFilter, setSelectedSizeFilter] = useState<string | null>(null);
  const [selectedColorFilter, setSelectedColorFilter] = useState<string | null>(null);
  const [selectedPriceFilter, setSelectedPriceFilter] = useState<'all' | 'under-999' | '1000-1499' | '1500-2499' | '2500-plus'>('all');
  const [inStockOnlyFilter, setInStockOnlyFilter] = useState<boolean>(false);
  const [isFilterDrawerOpen, setIsFilterDrawerOpen] = useState(false);
  const [isSortDropdownOpen, setIsSortDropdownOpen] = useState(false);
  const [mobileGridColumns, setMobileGridColumns] = useState<1 | 2>(2);
  const [isGridLoading, setIsGridLoading] = useState<boolean>(products.length === 0);

  useEffect(() => {
    if (products.length > 0) {
      setIsGridLoading(false);
    }
  }, [products]);

  const publishedProducts = useMemo(
    () => products.filter((p) => p.published !== false),
    [products]
  );

  // Clean ordered primary categories (Kurti [includes Kurti Sets], Trouser, Jewellery + any extra admin categories)
  const orderedCategories = useMemo(() => {
    const preferredOrder = ['kurti', 'trouser', 'jewellery'];
    return [...categories]
      .filter((c) => {
        const sl = (c.slug || '').toLowerCase();
        return sl !== 'kurti-set' && sl !== 'kurti-sets';
      })
      .sort((a, b) => {
        const idxA = preferredOrder.indexOf((a.slug || '').toLowerCase());
        const idxB = preferredOrder.indexOf((b.slug || '').toLowerCase());
        if (idxA !== -1 && idxB !== -1) return idxA - idxB;
        if (idxA !== -1) return -1;
        if (idxB !== -1) return 1;
        return (a.order || 0) - (b.order || 0);
      });
  }, [categories]);

  const selectedCategoryObj = useMemo(() => {
    if (!activeCategoryFilter) return undefined;
    const s = activeCategoryFilter.toLowerCase();
    return orderedCategories.find(
      (c) => c.slug.toLowerCase() === s || c.name.toLowerCase() === s
    );
  }, [orderedCategories, activeCategoryFilter]);

  const activeSubcategories = useMemo(() => {
    if (!selectedCategoryObj) return [];
    const baseSubs = Array.isArray(selectedCategoryObj.subcategories)
      ? selectedCategoryObj.subcategories
          .map((s: any, idx: number) =>
            typeof s === 'string'
              ? { id: `sub-${idx}`, name: s, slug: s.toLowerCase().replace(/\s+/g, '-') }
              : {
                  id: s.id || `sub-${idx}`,
                  name: s.name || s.slug || '',
                  slug: (s.slug || s.name || '').toLowerCase().replace(/\s+/g, '-'),
                }
          )
          .filter((s) => s.name && s.slug && s.slug !== 'kurti-set' && s.slug !== 'kurti-sets')
      : [];

    if (selectedCategoryObj.slug.toLowerCase() === 'kurti') {
      return [...baseSubs, { id: 'sub-kurti-set', name: 'Kurti Sets', slug: 'kurti-set' }];
    }
    return baseSubs;
  }, [selectedCategoryObj]);

  const filteredProducts = useMemo(() => {
    return publishedProducts
      .filter((p) => {
        if (activeCategoryFilter) {
          const catSlug = activeCategoryFilter.toLowerCase();
          const pCat = (p.category || '').toLowerCase().replace(/\s+/g, '-');
          const pSub = (p.subcategory || '').toLowerCase().replace(/\s+/g, '-');
          const pName = (p.name || '').toLowerCase();

          let matches =
            pCat === catSlug ||
            pSub === catSlug ||
            pCat.includes(catSlug) ||
            catSlug.includes(pCat);

          if (!matches) {
            if (catSlug === 'kurti') {
              matches =
                p.category.toLowerCase().includes('kurti') ||
                pName.includes('kurti') ||
                pCat.includes('set');
            } else if (catSlug === 'kurti-set' || catSlug === 'kurti-sets' || catSlug === 'sets') {
              matches = pCat.includes('set') || pSub.includes('set') || pName.includes('kurti set');
            } else if (catSlug === 'trouser' || catSlug === 'trousers' || catSlug === 'bottom') {
              matches =
                pCat.includes('trouser') ||
                pCat.includes('bottom') ||
                pSub.includes('pant') ||
                pSub.includes('palazzo') ||
                pName.includes('trouser') ||
                pName.includes('pant');
            } else if (catSlug === 'jewellery' || catSlug === 'jewelry') {
              matches =
                pCat.includes('jewel') ||
                pSub.includes('jewel') ||
                pName.includes('jewel') ||
                pName.includes('earring') ||
                pName.includes('necklace');
            }
          }
          if (!matches) return false;
        }

        if (activeSubcategoryFilter) {
          const sSlug = activeSubcategoryFilter.toLowerCase().replace(/\s+/g, '-');
          const pCat = (p.category || '').toLowerCase().replace(/\s+/g, '-');
          const pSub = (p.subcategory || '').toLowerCase().replace(/\s+/g, '-');
          const pName = (p.name || '').toLowerCase();

          if (sSlug === 'kurti-set' || sSlug === 'kurti-sets') {
            const isSet =
              pCat.includes('set') ||
              pSub.includes('set') ||
              pName.includes('kurti set') ||
              p.category.toLowerCase().includes('set');
            if (!isSet) return false;
          } else {
            let matchSub =
              pSub === sSlug ||
              pSub.includes(sSlug) ||
              sSlug.includes(pSub) ||
              pName.includes(sSlug.replace(/-/g, ' '));
            if (!matchSub) {
              if (sSlug === 'printed') {
                matchSub = pSub.includes('print') || pName.includes('print');
              } else if (sSlug === 'embroidered') {
                matchSub =
                  pSub.includes('embroider') ||
                  pName.includes('embroider') ||
                  pName.includes('zari') ||
                  pName.includes('chikankari');
              } else if (sSlug === 'solids' || sSlug === 'simple') {
                matchSub =
                  !pCat.includes('set') &&
                  (pSub.includes('solid') ||
                    pName.includes('solid') ||
                    (!pSub.includes('print') &&
                      !pSub.includes('embroider') &&
                      !pName.includes('printed') &&
                      !pName.includes('embroidered')));
              } else if (sSlug === 'straight-fit') {
                matchSub = pSub.includes('straight') || pSub.includes('tailored') || pName.includes('straight');
              } else if (sSlug === 'regular-fit') {
                matchSub = pSub.includes('regular') || pSub.includes('palazzo') || pName.includes('palazzo');
              }
            }
            if (!matchSub) return false;
          }
        }

        if (inStockOnlyFilter) {
          if (p.inStock === false) return false;
          const stockVals = Object.values(p.stockBySize || {}).map((v) => Number(v) || 0);
          if (stockVals.length > 0 && stockVals.reduce((s, c) => s + c, 0) <= 0) {
            return false;
          }
        }

        if (selectedPriceFilter !== 'all') {
          const pr = Number(p.price) || 0;
          if (selectedPriceFilter === 'under-999' && pr >= 1000) return false;
          if (selectedPriceFilter === '1000-1499' && (pr < 1000 || pr > 1499)) return false;
          if (selectedPriceFilter === '1500-2499' && (pr < 1500 || pr > 2499)) return false;
          if (selectedPriceFilter === '2500-plus' && pr < 2500) return false;
        }

        if (selectedSizeFilter) {
          const isFree =
            selectedSizeFilter.toLowerCase() === 'free size' &&
            (!p.sizes || p.sizes.length === 0 || p.sizes.some((s) => s.toLowerCase().includes('free')));
          const hasSizeListed = isFree || p.sizes.includes(selectedSizeFilter);
          if (!hasSizeListed) return false;
          const sizeStock =
            p.stockBySize?.[selectedSizeFilter] ??
            (isFree ? p.stockBySize?.['Free size'] : undefined);
          if (sizeStock !== undefined && Number(sizeStock) <= 0) return false;
        }

        if (selectedColorFilter) {
          const hasColor =
            (p.color && p.color.toLowerCase() === selectedColorFilter.toLowerCase()) ||
            p.colorOptions?.some((c) => c.name.toLowerCase() === selectedColorFilter.toLowerCase());
          if (!hasColor) return false;
        }

        if (localSearch.trim()) {
          const q = localSearch.trim().toLowerCase();
          const matchSearch =
            (p.name || '').toLowerCase().includes(q) ||
            (p.category || '').toLowerCase().includes(q) ||
            (p.subcategory || '').toLowerCase().includes(q) ||
            (p.fabric || '').toLowerCase().includes(q);
          if (!matchSearch) return false;
        }

        return true;
      })
      .sort((a, b) => {
        if (priceSort === 'low-high') return a.price - b.price;
        if (priceSort === 'high-low') return b.price - a.price;
        if (priceSort === 'bestsellers') return (b.salesCount || 0) - (a.salesCount || 0);
        const bTime = new Date(b.createdAt || 0).getTime() || 0;
        const aTime = new Date(a.createdAt || 0).getTime() || 0;
        if (bTime !== aTime) return bTime - aTime;
        return 0;
      });
  }, [
    publishedProducts,
    activeCategoryFilter,
    activeSubcategoryFilter,
    inStockOnlyFilter,
    selectedPriceFilter,
    selectedSizeFilter,
    selectedColorFilter,
    localSearch,
    priceSort,
  ]);

  const listingItems = useMemo(
    () => expandProductsForListing(filteredProducts),
    [filteredProducts]
  );

  const allAvailableSizes = ['XS', 'S', 'M', 'L', 'XL', 'XXL', 'Free size'];

  const allAvailableColors = useMemo(() => {
    const set = new Set<string>();
    publishedProducts.forEach((p) => {
      if (p.color && p.color.trim()) set.add(p.color.trim());
      if (Array.isArray(p.colorOptions)) {
        p.colorOptions.forEach((c) => {
          if (c?.name && c.name.trim()) set.add(c.name.trim());
        });
      }
    });
    return Array.from(set).slice(0, 14);
  }, [publishedProducts]);

  const hasActiveFilters = Boolean(
    activeCategoryFilter ||
      activeSubcategoryFilter ||
      selectedSizeFilter ||
      selectedColorFilter ||
      selectedPriceFilter !== 'all' ||
      inStockOnlyFilter ||
      localSearch.trim()
  );

  const handleResetFilters = () => {
    setActiveCategoryFilter(null);
    setActiveSubcategoryFilter(null);
    setSelectedSizeFilter(null);
    setSelectedColorFilter(null);
    setSelectedPriceFilter('all');
    setInStockOnlyFilter(false);
    setLocalSearch('');
    setPriceSort('featured');
  };

  const sortOptions = [
    { value: 'featured', label: 'Featured' },
    { value: 'bestsellers', label: 'Best Sellers' },
    { value: 'low-high', label: 'Price: Low to High' },
    { value: 'high-low', label: 'Price: High to Low' },
  ];

  return (
    <div className="w-full bg-white font-sans text-zinc-900 pb-20 sm:pb-14">
      {/* Editorial Page Header */}
      <section className="w-full border-b border-zinc-200 bg-white">
        <div className="max-w-[1920px] mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8 flex flex-col sm:flex-row sm:items-end justify-between gap-4">
          <div className="space-y-1.5">
            <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-[11px] uppercase tracking-[0.16em] text-zinc-500">
              <button
                type="button"
                onClick={() => {
                  setSelectedCategorySlug(null);
                  setSelectedSubcategorySlug(null);
                  setSubcategoriesShowcaseCategorySlug(null);
                  setActiveView('home');
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                className="hover:text-zinc-950 transition cursor-pointer"
              >
                Home
              </button>
              <span aria-hidden="true">/</span>
              <span className="text-zinc-900 font-semibold">All Products</span>
            </nav>
            <div className="flex items-baseline gap-3 flex-wrap">
              <h1 className="text-2xl sm:text-3xl font-semibold tracking-tight text-zinc-950">
                All Products
              </h1>
              <span className="text-xs text-zinc-500 tabular-nums">
                {listingItems.length} {listingItems.length === 1 ? 'item' : 'items'}
              </span>
            </div>
            <p className="text-xs sm:text-sm text-zinc-600 max-w-xl">
              Explore the complete RedMode collection across Kurtis, Kurti Sets, Trousers, and handcrafted Jewellery.
            </p>
          </div>

          {/* Inline Search Filter */}
          <div className="relative w-full sm:w-72">
            <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={localSearch}
              onChange={(e) => setLocalSearch(e.target.value)}
              placeholder="Search kurtis, sets, trousers..."
              aria-label="Filter all products"
              className="w-full pl-9 pr-8 py-2 text-xs sm:text-sm bg-zinc-50 border border-zinc-200 focus:border-zinc-900 focus:bg-white focus:outline-none transition text-zinc-900 placeholder:text-zinc-400"
            />
            {localSearch && (
              <button
                type="button"
                onClick={() => setLocalSearch('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-900 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Primary Category Filter Bar */}
      <div className="w-full bg-zinc-50/70 border-b border-zinc-200">
        <div className="max-w-[1920px] mx-auto px-3 sm:px-6 lg:px-8 py-2.5 flex items-center gap-2 overflow-x-auto no-scrollbar">
          <button
            type="button"
            id="all-products-tab-all"
            onClick={() => {
              setActiveCategoryFilter(null);
              setActiveSubcategoryFilter(null);
            }}
            className={`px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] transition whitespace-nowrap shrink-0 cursor-pointer border ${
              !activeCategoryFilter
                ? 'bg-zinc-950 text-white border-zinc-950'
                : 'bg-white text-zinc-700 border-zinc-200 hover:border-zinc-900 hover:text-zinc-950'
            }`}
          >
            All Products
          </button>

          {orderedCategories.map((cat) => {
            const isSelected = activeCategoryFilter?.toLowerCase() === cat.slug.toLowerCase();
            return (
              <button
                key={cat.id}
                type="button"
                id={`all-products-tab-${cat.slug}`}
                onClick={() => {
                  setActiveCategoryFilter(isSelected ? null : cat.slug);
                  setActiveSubcategoryFilter(null);
                }}
                className={`px-3.5 py-1.5 text-[11px] font-semibold uppercase tracking-[0.14em] transition whitespace-nowrap shrink-0 cursor-pointer border ${
                  isSelected
                    ? 'bg-zinc-950 text-white border-zinc-950'
                    : 'bg-white text-zinc-700 border-zinc-200 hover:border-zinc-900 hover:text-zinc-950'
                }`}
              >
                {cat.name}
              </button>
            );
          })}
        </div>
      </div>

      {/* Subcategory Quick Bar when a category with subcategories is chosen */}
      {activeSubcategories.length > 0 && (
        <div className="w-full bg-white border-b border-zinc-200/80">
          <div className="max-w-[1920px] mx-auto px-3 sm:px-6 lg:px-8 py-2 flex items-center gap-2 overflow-x-auto no-scrollbar">
            <span className="text-[10px] font-semibold uppercase tracking-[0.16em] text-zinc-400 mr-1 shrink-0 select-none">
              Style
            </span>
            <button
              type="button"
              onClick={() => setActiveSubcategoryFilter(null)}
              className={`px-3 py-1 text-[11px] font-medium uppercase tracking-[0.12em] transition whitespace-nowrap shrink-0 cursor-pointer border ${
                !activeSubcategoryFilter
                  ? 'bg-zinc-900 text-white border-zinc-900'
                  : 'bg-zinc-50 text-zinc-700 border-zinc-200 hover:border-zinc-800 hover:text-zinc-950'
              }`}
            >
              All {selectedCategoryObj?.name}
            </button>
            {activeSubcategories.map((sub) => {
              const isSubSelected = activeSubcategoryFilter?.toLowerCase() === sub.slug.toLowerCase();
              return (
                <button
                  key={sub.id}
                  type="button"
                  onClick={() => setActiveSubcategoryFilter(isSubSelected ? null : sub.slug)}
                  className={`px-3 py-1 text-[11px] font-medium uppercase tracking-[0.12em] transition whitespace-nowrap shrink-0 cursor-pointer border ${
                    isSubSelected
                      ? 'bg-zinc-900 text-white border-zinc-900'
                      : 'bg-zinc-50 text-zinc-700 border-zinc-200 hover:border-zinc-800 hover:text-zinc-950'
                  }`}
                >
                  {sub.name}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Filter & Sort Toolbar */}
      <div className="w-full bg-white text-zinc-900 border-b border-zinc-200 relative z-20">
        <div className="max-w-[1920px] mx-auto px-3 sm:px-6 lg:px-8 h-11 sm:h-12 flex items-center justify-between">
          <div className="flex items-center gap-4 sm:gap-6 lg:gap-8">
            <button
              type="button"
              id="all-products-filter-btn"
              onClick={() => setIsFilterDrawerOpen(true)}
              className="flex items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs font-semibold uppercase tracking-[0.16em] text-zinc-900 hover:text-black cursor-pointer select-none transition"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 stroke-[1.8]" />
              <span>Filter</span>
              {hasActiveFilters && (
                <span className="text-[10px] text-[#E52229] font-bold">· Active</span>
              )}
            </button>

            <div className="relative">
              <button
                type="button"
                id="all-products-sort-btn"
                onClick={() => setIsSortDropdownOpen((prev) => !prev)}
                className="flex items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs font-semibold uppercase tracking-[0.16em] text-zinc-900 hover:text-black cursor-pointer select-none transition"
              >
                <ArrowUpDown className="w-3.5 h-3.5 stroke-[1.8]" />
                <span>Sort By</span>
              </button>

              {isSortDropdownOpen && (
                <>
                  <div
                    className="fixed inset-0 z-40"
                    onClick={() => setIsSortDropdownOpen(false)}
                  />
                  <div className="absolute left-0 top-full mt-2 w-52 bg-white text-zinc-900 border border-zinc-200 shadow-xl z-50 py-1.5 text-xs">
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

            {hasActiveFilters && (
              <button
                type="button"
                onClick={handleResetFilters}
                className="text-[11px] font-medium text-zinc-500 hover:text-zinc-950 underline underline-offset-4 cursor-pointer whitespace-nowrap"
              >
                Clear All
              </button>
            )}
          </div>

          {/* Mobile 1-col / 2-col Grid Toggle */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setMobileGridColumns((prev) => (prev === 1 ? 2 : 1))}
              className={`p-1.5 transition cursor-pointer select-none md:hidden ${
                mobileGridColumns === 2 ? 'text-black' : 'text-zinc-400 hover:text-zinc-700'
              }`}
              title={mobileGridColumns === 1 ? 'Switch to 2 Column Grid' : 'Switch to Single Product View'}
              aria-label="Toggle Grid Columns"
            >
              <svg
                className={`w-4 h-4 ${mobileGridColumns === 2 ? 'stroke-[2]' : 'stroke-[1.3]'}`}
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
              >
                <rect x="2" y="2" width="12" height="12" rx="0.5" />
                <line x1="8" y1="2" x2="8" y2="14" />
              </svg>
            </button>
          </div>
        </div>
      </div>

      {/* Product Grid */}
      <div className="w-full bg-white pt-4 sm:pt-6 pb-16">
        <div className="w-full max-w-[1920px] mx-auto px-2 sm:px-4 md:px-6 lg:px-8">
          {isGridLoading ? (
            <ProductGridSkeleton
              count={8}
              gridColumns={4}
              mobileGridColumns={mobileGridColumns}
              hideColorOptions={false}
            />
          ) : listingItems.length > 0 ? (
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
          ) : (
            <div className="py-24 text-center">
              <h2 className="text-base font-medium uppercase tracking-widest text-zinc-800 mb-2">
                No products match your filters
              </h2>
              <p className="text-xs text-zinc-500 mb-6">
                Try clearing filters or browsing all categories.
              </p>
              <button
                type="button"
                onClick={handleResetFilters}
                className="px-8 py-3 border border-zinc-950 text-xs font-medium uppercase tracking-widest hover:bg-zinc-950 hover:text-white transition cursor-pointer"
              >
                Reset Filters
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Filter Slide-Over Drawer */}
      {isFilterDrawerOpen && (
        <div className="fixed inset-0 z-50 overflow-hidden">
          <div
            className="absolute inset-0 bg-black/40 backdrop-blur-xs"
            onClick={() => setIsFilterDrawerOpen(false)}
          />
          <div className="fixed inset-y-0 left-0 max-w-md w-full bg-white shadow-2xl flex flex-col z-10">
            <div className="h-16 px-6 border-b border-zinc-200 flex items-center justify-between">
              <span className="text-sm font-medium uppercase tracking-[0.18em] text-zinc-950">
                Filters
              </span>
              <button
                type="button"
                onClick={() => setIsFilterDrawerOpen(false)}
                className="p-1.5 text-zinc-500 hover:text-black transition cursor-pointer"
                aria-label="Close Filters"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6 space-y-8 divide-y divide-zinc-100">
              {/* Category */}
              <div className="space-y-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                  Category
                </span>
                <div className="space-y-1.5 text-xs">
                  <button
                    type="button"
                    onClick={() => {
                      setActiveCategoryFilter(null);
                      setActiveSubcategoryFilter(null);
                    }}
                    className={`w-full text-left py-2 px-2.5 flex items-center justify-between transition cursor-pointer ${
                      !activeCategoryFilter
                        ? 'text-black font-bold bg-zinc-100'
                        : 'text-zinc-600 hover:text-black hover:bg-zinc-50'
                    }`}
                  >
                    <span>All Products</span>
                    <span className="text-zinc-400 tabular-nums">{publishedProducts.length}</span>
                  </button>
                  {orderedCategories.map((cat) => {
                    const isSelected = activeCategoryFilter === cat.slug;
                    return (
                      <div key={cat.id}>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveCategoryFilter(cat.slug);
                            setActiveSubcategoryFilter(null);
                          }}
                          className={`w-full text-left py-2 px-2.5 flex items-center justify-between transition cursor-pointer ${
                            isSelected
                              ? 'text-black font-bold bg-zinc-100'
                              : 'text-zinc-600 hover:text-black hover:bg-zinc-50'
                          }`}
                        >
                          <span>{cat.name}</span>
                        </button>
                        {isSelected && activeSubcategories.length > 0 && (
                          <div className="pl-4 py-1 space-y-1">
                            {activeSubcategories.map((sub) => {
                              const isSubSelected = activeSubcategoryFilter === sub.slug;
                              return (
                                <button
                                  key={sub.id}
                                  type="button"
                                  onClick={() =>
                                    setActiveSubcategoryFilter(isSubSelected ? null : sub.slug)
                                  }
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
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Price Range */}
              <div className="pt-6 space-y-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                  Price Range
                </span>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  {[
                    { id: 'all', label: 'All Prices' },
                    { id: 'under-999', label: 'Under ₹999' },
                    { id: '1000-1499', label: '₹1,000 – ₹1,499' },
                    { id: '1500-2499', label: '₹1,500 – ₹2,499' },
                    { id: '2500-plus', label: '₹2,500+' },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setSelectedPriceFilter(opt.id as any)}
                      className={`py-2 px-3 border text-left transition cursor-pointer tabular-nums ${
                        selectedPriceFilter === opt.id
                          ? 'border-zinc-950 bg-zinc-950 text-white font-semibold'
                          : 'border-zinc-200 text-zinc-700 hover:border-zinc-900'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* Size */}
              <div className="pt-6 space-y-3">
                <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                  Size
                </span>
                <div className="flex flex-wrap gap-2">
                  {allAvailableSizes.map((sz) => (
                    <button
                      key={sz}
                      type="button"
                      onClick={() => setSelectedSizeFilter(selectedSizeFilter === sz ? null : sz)}
                      className={`px-3.5 py-1.5 text-xs border transition cursor-pointer ${
                        selectedSizeFilter === sz
                          ? 'border-zinc-950 bg-zinc-950 text-white font-semibold'
                          : 'border-zinc-200 text-zinc-700 hover:border-zinc-900'
                      }`}
                    >
                      {sz}
                    </button>
                  ))}
                </div>
              </div>

              {/* Color */}
              {allAvailableColors.length > 0 && (
                <div className="pt-6 space-y-3">
                  <span className="text-xs font-semibold uppercase tracking-wider text-zinc-950 block">
                    Color
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {allAvailableColors.map((col) => (
                      <button
                        key={col}
                        type="button"
                        onClick={() => setSelectedColorFilter(selectedColorFilter === col ? null : col)}
                        className={`px-3 py-1.5 text-xs border transition cursor-pointer ${
                          selectedColorFilter === col
                            ? 'border-zinc-950 bg-zinc-950 text-white font-semibold'
                            : 'border-zinc-200 text-zinc-700 hover:border-zinc-900'
                        }`}
                      >
                        {col}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Availability */}
              <div className="pt-6">
                <label className="flex items-center justify-between cursor-pointer text-xs text-zinc-800">
                  <span className="font-semibold uppercase tracking-wider">In Stock Only</span>
                  <input
                    type="checkbox"
                    checked={inStockOnlyFilter}
                    onChange={(e) => setInStockOnlyFilter(e.target.checked)}
                    className="w-4 h-4 accent-zinc-950 cursor-pointer"
                  />
                </label>
              </div>
            </div>

            <div className="p-4 border-t border-zinc-200 flex items-center gap-3">
              <button
                type="button"
                onClick={handleResetFilters}
                className="flex-1 py-3 border border-zinc-300 text-xs font-semibold uppercase tracking-widest text-zinc-800 hover:border-zinc-950 transition cursor-pointer"
              >
                Reset
              </button>
              <button
                type="button"
                onClick={() => setIsFilterDrawerOpen(false)}
                className="flex-1 py-3 bg-zinc-950 text-white text-xs font-semibold uppercase tracking-widest hover:bg-zinc-800 transition cursor-pointer"
              >
                View {listingItems.length}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
