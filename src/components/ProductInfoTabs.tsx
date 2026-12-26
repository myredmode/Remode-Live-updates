import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { Product, StoreSettings } from '../types';
import {
  buildShippingSummaryHighlights,
  normalizeFabricCare,
  normalizeProductAttributes,
  resolveManufacturerDetails,
} from '../utils/productInfo';
import { ShippingPolicyContent } from './ShippingPolicy';
import { ReturnsExchangeContent } from './ReturnsExchange';

export type ProductInfoTabKey = 'description' | 'fabric' | 'manufacturer' | 'shipping';

const TABS: { key: ProductInfoTabKey; label: string }[] = [
  { key: 'description', label: 'DESCRIPTION' },
  { key: 'fabric', label: 'FABRIC & CARE' },
  { key: 'manufacturer', label: 'MANUFACTURER DETAILS' },
  { key: 'shipping', label: 'SHIPPING, RETURN & EXCHANGE' },
];

interface ProductInfoTabsProps {
  product: Product;
  activeColor?: string | null;
  activeVariantDescription?: string | null;
  settings?: Partial<StoreSettings> | null;
}

export const ProductInfoTabs: React.FC<ProductInfoTabsProps> = ({
  product,
  activeColor,
  activeVariantDescription,
  settings,
}) => {
  const [activeTab, setActiveTab] = useState<ProductInfoTabKey>('description');
  const [openMobileSections, setOpenMobileSections] = useState<Record<ProductInfoTabKey, boolean>>({
    description: true,
    fabric: false,
    manufacturer: false,
    shipping: false,
  });
  const [isShippingExpanded, setIsShippingExpanded] = useState<boolean>(false);
  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Reset to default DESCRIPTION tab and collapsed shipping when navigating to another product
  useEffect(() => {
    setActiveTab('description');
    setOpenMobileSections({
      description: true,
      fabric: false,
      manufacturer: false,
      shipping: false,
    });
    setIsShippingExpanded(false);
  }, [product.id]);

  const introText = useMemo(() => {
    return (activeVariantDescription || product.description || '').trim();
  }, [activeVariantDescription, product.description]);

  const attributes = useMemo(
    () => normalizeProductAttributes(product, activeColor),
    [product, activeColor]
  );

  const highlights = useMemo(() => {
    if (!Array.isArray(product.highlights)) return [];
    return product.highlights.map((h) => String(h || '').trim()).filter(Boolean);
  }, [product.highlights]);

  const sizeAndFit = useMemo(() => (product.sizeAndFit || '').trim(), [product.sizeAndFit]);

  const fabricCareRows = useMemo(() => {
    const fc = normalizeFabricCare(product);
    return [
      { label: 'Fabric Type', value: fc.fabricType || '' },
      { label: 'Fabric Composition', value: fc.fabricComposition || '' },
      { label: 'Fabric Feel', value: fc.fabricFeel || '' },
      { label: 'Wash Care', value: fc.washCare || '' },
      { label: 'Ironing Instructions', value: fc.ironingInstructions || '' },
      { label: 'Additional Care', value: fc.additionalCare || '' },
    ].filter((row) => row.value.trim().length > 0);
  }, [product]);

  const manufacturerRows = useMemo(() => {
    const { details } = resolveManufacturerDetails(product, settings);
    return [
      { label: 'Company Name', value: details.companyName },
      { label: 'Manufacturer Name', value: details.manufacturerName },
      { label: 'Address', value: details.manufacturerAddress },
      { label: 'Country of Origin', value: details.countryOfOrigin },
      { label: 'Commodity', value: details.commodity },
      { label: 'Net Quantity', value: details.netQuantity },
      { label: 'Contact Number', value: details.contactNumber },
      { label: 'Email Address', value: details.emailAddress },
    ].filter((row) => (row.value || '').trim().length > 0);
  }, [product, settings]);

  const shippingHighlights = useMemo(
    () => buildShippingSummaryHighlights(settings),
    [settings]
  );

  const handleDesktopTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex = -1;
    if (e.key === 'ArrowRight') nextIndex = (index + 1) % TABS.length;
    if (e.key === 'ArrowLeft') nextIndex = (index - 1 + TABS.length) % TABS.length;
    if (e.key === 'Home') nextIndex = 0;
    if (e.key === 'End') nextIndex = TABS.length - 1;
    if (nextIndex >= 0) {
      e.preventDefault();
      setActiveTab(TABS[nextIndex].key);
      tabButtonRefs.current[nextIndex]?.focus({ preventScroll: true });
    }
  };

  const toggleMobileSection = (key: ProductInfoTabKey) => {
    setOpenMobileSections((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const renderDescriptionContent = () => (
    <div className="space-y-6 text-[14px] leading-relaxed text-[#222222]">
      <div className="space-y-2">
        <h3 className="text-[14px] font-medium tracking-[0.02em] text-[#222222]">
          {product.name}
        </h3>
        {introText && (
          <p className="whitespace-pre-line text-[#222222]/85 leading-[1.65]">{introText}</p>
        )}
      </div>

      {attributes.length > 0 && (
        <div className="pt-5 border-t border-[#E5E5E5]">
          <h4 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#777777] mb-3.5">
            Product Details
          </h4>
          <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-8 gap-y-2.5">
            {attributes.map((attr, idx) => (
              <div
                key={`${attr.label}-${idx}`}
                className="flex items-baseline justify-between gap-4 py-1.5 border-b border-[#E5E5E5]/70"
              >
                <dt className="text-[12px] text-[#777777] shrink-0">{attr.label}</dt>
                <dd className="text-[13px] text-[#222222] text-right">{attr.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {highlights.length > 0 && (
        <div className="pt-5 border-t border-[#E5E5E5]">
          <h4 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#777777] mb-3">
            Highlights
          </h4>
          <ul className="space-y-1.5 text-[13px] text-[#222222]/90">
            {highlights.map((bullet, idx) => (
              <li key={idx} className="flex items-start gap-2.5">
                <span className="mt-[8px] w-1 h-1 rounded-full bg-[#222222] shrink-0" />
                <span>{bullet}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {sizeAndFit && (
        <div className="pt-5 border-t border-[#E5E5E5] space-y-2">
          <h4 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#777777]">
            Size &amp; Fit
          </h4>
          <p className="whitespace-pre-line text-[13px] leading-[1.65] text-[#222222]/90">
            {sizeAndFit}
          </p>
        </div>
      )}

      {!introText && attributes.length === 0 && highlights.length === 0 && !sizeAndFit && (
        <p className="text-[13px] text-[#777777]">
          Product description details will be updated soon.
        </p>
      )}
    </div>
  );

  const renderFabricCareContent = () => (
    <div className="text-[14px] leading-relaxed text-[#222222]">
      {fabricCareRows.length > 0 ? (
        <dl className="divide-y divide-[#E5E5E5]">
          {fabricCareRows.map((row) => (
            <div
              key={row.label}
              className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-1 sm:gap-6 py-3 first:pt-0 last:pb-0"
            >
              <dt className="text-[12px] text-[#777777]">{row.label}</dt>
              <dd className="text-[13px] text-[#222222] whitespace-pre-line">{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-[13px] text-[#777777]">
          Fabric and care instructions have not been specified for this product.
        </p>
      )}
    </div>
  );

  const renderManufacturerContent = () => (
    <div className="text-[14px] leading-relaxed text-[#222222]">
      {manufacturerRows.length > 0 ? (
        <dl className="divide-y divide-[#E5E5E5]">
          {manufacturerRows.map((row) => (
            <div
              key={row.label}
              className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-1 sm:gap-6 py-3 first:pt-0 last:pb-0"
            >
              <dt className="text-[12px] text-[#777777]">{row.label}</dt>
              <dd className="text-[13px] text-[#222222] break-words">{row.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="text-[13px] text-[#777777]">
          Manufacturer details are currently unavailable.
        </p>
      )}
    </div>
  );

  const renderShippingContent = () => (
    <div className="space-y-5 text-[14px] leading-relaxed text-[#222222]">
      <div className="space-y-2.5">
        <h4 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#777777]">
          Shipping
        </h4>
        <ul className="space-y-1.5 text-[13px] text-[#222222]/90">
          {shippingHighlights.map((item, idx) => (
            <li key={idx} className="flex items-start gap-2.5">
              <span className="mt-[8px] w-1 h-1 rounded-full bg-[#222222] shrink-0" />
              <span>{item.label}</span>
            </li>
          ))}
        </ul>
      </div>

      {isShippingExpanded && (
        <div className="pt-5 border-t border-[#E5E5E5] space-y-8">
          <div className="space-y-3">
            <h4 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#222222]">
              Shipping &amp; Delivery Policy
            </h4>
            <ShippingPolicyContent compact />
          </div>

          <div className="pt-6 border-t border-[#E5E5E5] space-y-3">
            <h4 className="text-[11px] font-semibold uppercase tracking-[0.1em] text-[#222222]">
              Returns &amp; Exchange Policy
            </h4>
            <ReturnsExchangeContent compact />
          </div>

          <div className="pt-4 border-t border-[#E5E5E5] flex flex-wrap items-center gap-x-6 gap-y-2 text-[12px]">
            <a
              href="/shipping-policy"
              className="text-[#222222] underline underline-offset-4 hover:text-[#777777] transition-colors"
            >
              View Full Shipping Policy
            </a>
            <a
              href="/returns-exchange"
              className="text-[#222222] underline underline-offset-4 hover:text-[#777777] transition-colors"
            >
              View Full Return &amp; Exchange Policy
            </a>
          </div>
        </div>
      )}

      <div>
        <button
          type="button"
          onClick={() => setIsShippingExpanded((prev) => !prev)}
          aria-expanded={isShippingExpanded}
          className="text-[12px] font-medium text-[#222222] underline underline-offset-4 hover:text-[#777777] transition-colors cursor-pointer"
        >
          {isShippingExpanded ? 'View Less' : 'View More'}
        </button>
      </div>
    </div>
  );

  const renderPanelContent = (key: ProductInfoTabKey) => {
    switch (key) {
      case 'description':
        return renderDescriptionContent();
      case 'fabric':
        return renderFabricCareContent();
      case 'manufacturer':
        return renderManufacturerContent();
      case 'shipping':
        return renderShippingContent();
    }
  };

  return (
    <section
      aria-label="More Information"
      className="pt-6 border-t border-[#E5E5E5] text-[#222222]"
      style={{ overflowAnchor: 'none' }}
    >
      <h2 className="text-[12px] font-semibold uppercase tracking-[0.12em] text-[#222222] mb-4">
        MORE INFORMATION
      </h2>

      {/* Desktop: Editorial Horizontal Tabs */}
      <div className="hidden md:block">
        <div
          role="tablist"
          aria-label="Product information tabs"
          className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-[#E5E5E5]"
        >
          {TABS.map((tab, index) => {
            const isSelected = activeTab === tab.key;
            return (
              <button
                key={tab.key}
                ref={(el) => {
                  tabButtonRefs.current[index] = el;
                }}
                type="button"
                role="tab"
                id={`pdp-tab-${tab.key}`}
                aria-selected={isSelected}
                aria-controls={`pdp-panel-${tab.key}`}
                tabIndex={isSelected ? 0 : -1}
                onClick={(e) => {
                  e.preventDefault();
                  setActiveTab(tab.key);
                }}
                onKeyDown={(e) => handleDesktopTabKeyDown(e, index)}
                className={`relative pb-3 text-[11px] font-medium uppercase tracking-[0.08em] whitespace-nowrap transition-colors cursor-pointer ${
                  isSelected
                    ? 'text-[#222222]'
                    : 'text-[#777777] hover:text-[#222222]'
                }`}
              >
                {tab.label}
                <span
                  aria-hidden="true"
                  className={`absolute bottom-0 left-0 right-0 h-[1.5px] bg-[#222222] transition-opacity duration-150 ${
                    isSelected ? 'opacity-100' : 'opacity-0'
                  }`}
                />
              </button>
            );
          })}
        </div>

        {/* Keep all panels mounted in DOM with hidden attribute for SEO & zero layout jump */}
        <div className="pt-6 pb-2">
          {TABS.map((tab) => (
            <div
              key={tab.key}
              role="tabpanel"
              id={`pdp-panel-${tab.key}`}
              aria-labelledby={`pdp-tab-${tab.key}`}
              hidden={activeTab !== tab.key}
            >
              {renderPanelContent(tab.key)}
            </div>
          ))}
        </div>
      </div>

      {/* Mobile: Clean Minimal Accordions */}
      <div className="md:hidden border-t border-[#E5E5E5] divide-y divide-[#E5E5E5]">
        {TABS.map((tab) => {
          const isOpen = openMobileSections[tab.key];
          return (
            <div key={tab.key}>
              <button
                type="button"
                aria-expanded={isOpen}
                aria-controls={`pdp-mobile-panel-${tab.key}`}
                onClick={() => toggleMobileSection(tab.key)}
                className="w-full py-3.5 flex items-center justify-between gap-4 text-left cursor-pointer"
              >
                <span className="text-[11px] font-semibold uppercase tracking-[0.08em] text-[#222222]">
                  {tab.label}
                </span>
                <ChevronDown
                  className={`w-4 h-4 text-[#777777] shrink-0 transition-transform duration-150 ${
                    isOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>
              <div
                id={`pdp-mobile-panel-${tab.key}`}
                hidden={!isOpen}
                className="pb-5 pt-1"
              >
                {renderPanelContent(tab.key)}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
};
