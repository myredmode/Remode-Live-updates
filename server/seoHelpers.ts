import type { Request } from 'express';

export interface ServerSeoPayload {
  title: string;
  description: string;
  keywords?: string;
  canonicalUrl: string;
  robots: 'index, follow' | 'noindex, nofollow';
  ogType: 'website' | 'product' | 'article';
  ogSiteName: string;
  ogImage: string;
  ogImageAlt: string;
  productPrice?: number;
  productCurrency?: string;
  productAvailability?: 'instock' | 'oos';
  productBrand?: string;
  jsonLd: Record<string, unknown>;
}

const DEFAULT_OG_IMAGE_PATH = '/android-chrome-512x512.png';

const CATEGORY_SEO_META: Record<
  string,
  { name: string; title: string; description: string; keywords: string }
> = {
  kurti: {
    name: 'Kurti',
    title: 'Designer Kurtis for Women – Cotton, Printed & Embroidered | REDMODE',
    description:
      'Shop handcrafted cotton, printed, and embroidered women kurtis online at REDMODE. Breathable fabrics, flattering cuts, COD available & pan-India delivery.',
    keywords: 'women kurti, cotton kurti, printed kurti, embroidered kurti, designer kurti online, REDMODE',
  },
  'kurti-set': {
    name: 'Kurti Sets',
    title: 'Women Kurti Sets – Festive & Everyday Ethnic Sets | REDMODE',
    description:
      'Explore elegant women kurti sets with matching pants and dupattas at REDMODE. Crafted for comfort, workwear, and festive occasions across India.',
    keywords: 'kurti set, women kurti pant set, ethnic wear set, festive kurti set, REDMODE',
  },
  trouser: {
    name: 'Trouser',
    title: 'Tailored Women Trousers – Straight Fit & Regular Fit | REDMODE',
    description:
      'Shop straight fit and regular fit cotton trousers for women at REDMODE. Comfortable all-day tailoring designed to pair effortlessly with kurtis.',
    keywords: 'women trousers, cotton trousers, straight fit pants, kurti pants, REDMODE',
  },
  jewellery: {
    name: 'Jewellery',
    title: 'Handcrafted Ethnic Jewellery – Oxidized & Festive Pieces | REDMODE',
    description:
      'Complete your ethnic look with REDMODE handcrafted oxidized and festive jewellery. Lightweight, statement designs delivered pan-India with COD.',
    keywords: 'ethnic jewellery, oxidized earrings, women fashion jewellery, festive jewellery, REDMODE',
  },
};

export function escapeHtmlAttr(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeXml(str: string): string {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function resolveRequestBaseUrl(req: Request): string {
  const configured = String(process.env.APP_URL || '').trim().replace(/\/+$/, '');
  const rawHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();

  if (configured && rawHost && !rawHost.includes('127.0.0.1') && !rawHost.includes('localhost')) {
    return configured;
  }
  if (rawHost) {
    const scheme = rawHost.includes('localhost') || rawHost.includes('127.0.0.1') ? rawProto || 'http' : 'https';
    return `${scheme}://${rawHost}`;
  }
  return configured || 'https://redmode.in';
}

export function resolveAbsoluteSeoImageUrl(
  rawImage: string | undefined | null,
  baseUrl: string,
  fallbackPath = DEFAULT_OG_IMAGE_PATH
): string {
  const fallback = `${baseUrl}${fallbackPath}`;
  if (!rawImage || typeof rawImage !== 'string') return fallback;
  const trimmed = rawImage.trim();
  if (!trimmed || trimmed.startsWith('__img_ref:') || trimmed.startsWith('data:')) {
    return fallback;
  }
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return trimmed;
  }
  if (trimmed.startsWith('/')) {
    return `${baseUrl}${trimmed}`;
  }
  return `${baseUrl}/${trimmed}`;
}

function getProductTotalStock(product: any): number {
  if (!product || product.inStock === false) return 0;
  let total = 0;
  if (product.stockBySize && typeof product.stockBySize === 'object') {
    for (const val of Object.values(product.stockBySize)) {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) total += n;
    }
  }
  if (Array.isArray(product.colorOptions) && product.colorOptions.length > 0) {
    for (const c of product.colorOptions) {
      if (c?.stockBySize && typeof c.stockBySize === 'object') {
        for (const val of Object.values(c.stockBySize)) {
          const n = Number(val);
          if (Number.isFinite(n) && n > 0) total += n;
        }
      } else if (Number.isFinite(Number(c?.stock)) && Number(c.stock) > 0) {
        total += Number(c.stock);
      }
    }
  }
  if (total > 0) return total;
  if (Number.isFinite(Number(product.stock))) {
    return Math.max(0, Number(product.stock));
  }
  // If no granular inventory object is attached, respect `inStock !== false`
  return product.inStock === false ? 0 : 10;
}

function getProductSlug(product: any): string {
  return String(product?.seo?.urlSlug || product?.slug || product?.id || '').trim();
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function findMatchingProductBySlugOrId(products: any[], slugOrId: string): any | null {
  const target = safeDecodeURIComponent(String(slugOrId || '').trim()).toLowerCase();
  if (!target) return null;
  return (
    products.find((p) => {
      if (!p || p.published === false) return false;
      const pid = String(p.id || '').trim().toLowerCase();
      const pslug = String(p.slug || '').trim().toLowerCase();
      const customSlug = String(p.seo?.urlSlug || '').trim().toLowerCase();
      return pid === target || pslug === target || (customSlug && customSlug === target);
    }) || null
  );
}

function buildProductDescription(product: any): string {
  const custom = String(product?.seo?.metaDescription || '').trim();
  if (custom.length >= 20) return custom.slice(0, 165);

  const name = String(product?.name || 'Designer Ethnic Wear').trim();
  const price = Number(product?.price || 0);
  const mrp = Number(product?.mrp || 0);
  const material = String(product?.material || product?.colorOptions?.[0]?.material || '').trim();
  const color = String(product?.color || product?.colorOptions?.[0]?.name || '').trim();
  const discount =
    mrp > price && price > 0 ? Math.round(((mrp - price) / mrp) * 100) : 0;

  const parts: string[] = [`Buy ${name}`];
  if (color && !name.toLowerCase().includes(color.toLowerCase())) {
    parts[0] += ` (${color})`;
  }
  if (price > 0) {
    parts[0] += ` at Rs ${price.toLocaleString('en-IN')}`;
  }
  if (discount >= 5) {
    parts.push(`${discount}% OFF`);
  }
  if (material) {
    parts.push(`Crafted in ${material}`);
  }
  parts.push('COD available & pan-India express delivery at REDMODE.');
  return parts.join('. ').replace(/\.\./g, '.').slice(0, 160);
}

export function buildRouteSeoMetadata(params: {
  pathname: string;
  baseUrl: string;
  products: any[];
}): ServerSeoPayload {
  const { pathname, baseUrl, products } = params;
  const cleanPath = (safeDecodeURIComponent(pathname || '/').split('?')[0] || '/').replace(/\/+$/, '') || '/';
  const segments = cleanPath.replace(/^\/+/, '').split('/').filter(Boolean);
  const first = (segments[0] || '').toLowerCase();
  const second = segments[1] || '';
  const defaultOgImage = `${baseUrl}${DEFAULT_OG_IMAGE_PATH}`;

  // 1. Private / Transactional routes -> strictly noindex
  if (
    [
      'admin',
      'admin-panel',
      'adminpanel',
      'admin_panel',
      'dashboard',
      'admin-login',
      'adminlogin',
      'login',
      'signin',
      'checkout',
      'order-success',
      'account',
      'my-account',
    ].includes(first)
  ) {
    const label =
      first.startsWith('admin') || first === 'dashboard'
        ? 'Admin Management Console | REDMODE'
        : first === 'checkout'
        ? 'Secure Checkout | REDMODE'
        : first === 'order-success'
        ? 'Order Confirmed | REDMODE'
        : first === 'account' || first === 'my-account'
        ? 'My Account & Orders | REDMODE'
        : 'Sign In | REDMODE';

    return {
      title: label,
      description: 'REDMODE secure customer and store operations portal.',
      canonicalUrl: `${baseUrl}${cleanPath}`,
      robots: 'noindex, nofollow',
      ogType: 'website',
      ogSiteName: 'REDMODE',
      ogImage: defaultOgImage,
      ogImageAlt: label,
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'WebPage',
        name: label,
        url: `${baseUrl}${cleanPath}`,
      },
    };
  }

  // 2. Product detail route (/product/:slug or /p/:slug or direct product slug)
  let matchedProduct: any = null;
  if ((first === 'product' || first === 'p') && second) {
    matchedProduct = findMatchingProductBySlugOrId(products, second);
  } else if (segments.length === 1 && first && !(first in CATEGORY_SEO_META)) {
    matchedProduct = findMatchingProductBySlugOrId(products, first);
  }

  if (matchedProduct) {
    const slug = getProductSlug(matchedProduct);
    const canonicalUrl = `${baseUrl}/product/${encodeURIComponent(slug)}`;
    const productName = String(matchedProduct.name || 'Designer Ethnic Wear').trim();
    const customTitle = String(matchedProduct.seo?.title || '').trim();
    const title = customTitle
      ? customTitle.includes('REDMODE')
        ? customTitle
        : `${customTitle} | REDMODE`
      : `${productName} | REDMODE`;
    const description = buildProductDescription(matchedProduct);

    const rawImages: string[] = [
      matchedProduct.mainImage,
      ...(Array.isArray(matchedProduct.images) ? matchedProduct.images : []),
      ...(Array.isArray(matchedProduct.colorOptions)
        ? matchedProduct.colorOptions.flatMap((c: any) => [c?.image, ...(Array.isArray(c?.images) ? c.images : [])])
        : []),
    ].filter((u) => typeof u === 'string' && u.trim() && !u.startsWith('data:') && !u.startsWith('__img_ref:'));

    const uniqueImages = Array.from(
      new Set(rawImages.map((img) => resolveAbsoluteSeoImageUrl(img, baseUrl)))
    );
    const primaryImage = uniqueImages[0] || defaultOgImage;
    const priceNum = Number(matchedProduct.price || matchedProduct.colorOptions?.[0]?.price || 0);
    const inStock = getProductTotalStock(matchedProduct) > 0;
    const catSlug = String(matchedProduct.category || '')
      .toLowerCase()
      .includes('set')
      ? 'kurti-set'
      : String(matchedProduct.category || '').toLowerCase().includes('trouser')
      ? 'trouser'
      : String(matchedProduct.category || '').toLowerCase().includes('jewel')
      ? 'jewellery'
      : 'kurti';

    const productJsonLd: Record<string, unknown> = {
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: productName,
      image: uniqueImages.length > 0 ? uniqueImages : [primaryImage],
      description: String(matchedProduct.description || description).trim(),
      sku: matchedProduct.sku || matchedProduct.id,
      mpn: matchedProduct.sku || matchedProduct.id,
      category: matchedProduct.category || 'Ethnic Wear',
      color: matchedProduct.color || matchedProduct.colorOptions?.[0]?.name || undefined,
      material: matchedProduct.material || undefined,
      brand: {
        '@type': 'Brand',
        name: matchedProduct.brand || 'REDMODE',
      },
      offers: {
        '@type': 'Offer',
        url: canonicalUrl,
        priceCurrency: 'INR',
        price: priceNum,
        itemCondition: 'https://schema.org/NewCondition',
        availability: inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
        seller: {
          '@type': 'Organization',
          name: 'REDMODE',
        },
        shippingDetails: {
          '@type': 'OfferShippingDetails',
          shippingDestination: {
            '@type': 'DefinedRegion',
            addressCountry: 'IN',
          },
        },
      },
    };

    if (matchedProduct.rating) {
      productJsonLd.aggregateRating = {
        '@type': 'AggregateRating',
        ratingValue: matchedProduct.rating,
        reviewCount: matchedProduct.reviewCount || 42,
        bestRating: '5',
        worstRating: '1',
      };
    }

    const breadcrumbJsonLd = {
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${baseUrl}/` },
        {
          '@type': 'ListItem',
          position: 2,
          name: matchedProduct.category || 'Collection',
          item: `${baseUrl}/${catSlug}`,
        },
        { '@type': 'ListItem', position: 3, name: productName, item: canonicalUrl },
      ],
    };

    return {
      title,
      description,
      keywords:
        matchedProduct.seo?.keywords ||
        [productName, matchedProduct.category, matchedProduct.subcategory, matchedProduct.material, 'REDMODE']
          .filter(Boolean)
          .join(', '),
      canonicalUrl,
      robots: 'index, follow',
      ogType: 'product',
      ogSiteName: 'REDMODE',
      ogImage: primaryImage,
      ogImageAlt: String(matchedProduct.seo?.imageAlt || title),
      productPrice: priceNum,
      productCurrency: 'INR',
      productAvailability: inStock ? 'instock' : 'oos',
      productBrand: matchedProduct.brand || 'REDMODE',
      jsonLd: {
        '@context': 'https://schema.org',
        '@graph': [productJsonLd, breadcrumbJsonLd],
      },
    };
  }

  // 3. Category & Catalogue routes
  const normalizedCatKey =
    first === 'kurtis'
      ? 'kurti'
      : first === 'kurti-sets' || first === 'kurtisets'
      ? 'kurti-set'
      : first === 'trousers' || first === 'pants'
      ? 'trouser'
      : first === 'jewelry'
      ? 'jewellery'
      : first === 'catalogue' || first === 'shop' || first === 'collection' || first === 'collections'
      ? second.toLowerCase()
      : first;

  if (normalizedCatKey && normalizedCatKey in CATEGORY_SEO_META) {
    const meta = CATEGORY_SEO_META[normalizedCatKey];
    const subLabel =
      second && first === normalizedCatKey
        ? second
            .split('-')
            .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
            .join(' ')
        : '';
    const canonicalPath = subLabel ? `/${normalizedCatKey}/${second.toLowerCase()}` : `/${normalizedCatKey}`;
    const canonicalUrl = `${baseUrl}${canonicalPath}`;
    const title = subLabel ? `${subLabel} ${meta.name} | REDMODE` : meta.title;
    const description = subLabel
      ? `Shop ${subLabel} ${meta.name} online at REDMODE. Handcrafted Indian ethnic wear with COD & pan-India express shipping.`
      : meta.description;

    return {
      title,
      description,
      keywords: meta.keywords,
      canonicalUrl,
      robots: 'index, follow',
      ogType: 'website',
      ogSiteName: 'REDMODE',
      ogImage: defaultOgImage,
      ogImageAlt: title,
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: subLabel ? `${subLabel} ${meta.name}` : meta.name,
        description,
        url: canonicalUrl,
        isPartOf: { '@type': 'WebSite', name: 'REDMODE', url: `${baseUrl}/` },
      },
    };
  }

  if (first === 'all-products' || (first === 'products' && !second)) {
    const canonicalUrl = `${baseUrl}/all-products`;
    const title = 'All Products — Kurtis, Kurti Sets, Trousers & Jewellery | REDMODE';
    const description =
      'Shop all REDMODE designer ethnic wear in one place — handcrafted Kurtis, Kurti Sets, tailored Trousers, and fine Jewellery with pan-India delivery.';
    return {
      title,
      description,
      keywords: 'all products, designer kurtis, kurti sets, trousers, ethnic jewellery, REDMODE',
      canonicalUrl,
      robots: 'index, follow',
      ogType: 'website',
      ogSiteName: 'REDMODE',
      ogImage: defaultOgImage,
      ogImageAlt: title,
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': 'CollectionPage',
        name: 'All Products | REDMODE',
        description,
        url: canonicalUrl,
      },
    };
  }

  // 4. Key Content & Policy Pages
  const staticPages: Record<
    string,
    { path: string; title: string; description: string; schemaType: string }
  > = {
    blogs: {
      path: '/blogs',
      title: 'REDMODE Fashion Journal – Ethnic Styling Guides & Trends',
      description:
        'Explore ethnic wear style guides, cotton kurti care tips, and festive outfit inspiration from REDMODE.',
      schemaType: 'Blog',
    },
    'size-guide': {
      path: '/size-guide',
      title: 'Official Size Chart & Fit Guide | REDMODE',
      description:
        'Find your perfect fit with REDMODE size charts. Detailed bust, waist, hip, and garment length measurements for women kurtis and trousers.',
      schemaType: 'WebPage',
    },
    faqs: {
      path: '/faqs',
      title: 'Frequently Asked Questions & Support | REDMODE',
      description:
        'Answers about ordering, Cash on Delivery confirmation, pan-India shipping, easy returns, and exchanges at REDMODE.',
      schemaType: 'FAQPage',
    },
    contact: {
      path: '/contact',
      title: 'Contact Us & Customer Support | REDMODE',
      description:
        'Need help with sizing, order tracking, or WhatsApp support? Contact the REDMODE concierge team.',
      schemaType: 'ContactPage',
    },
    'shipping-policy': {
      path: '/shipping-policy',
      title: 'Shipping & Express Delivery Policy | REDMODE',
      description:
        'Read about REDMODE dispatch timelines, free shipping options, and pan-India courier delivery via Delhivery.',
      schemaType: 'WebPage',
    },
    'returns-exchange': {
      path: '/returns-exchange',
      title: 'Returns & Size Exchange Policy | REDMODE',
      description:
        'Simple returns and size exchange policy for all REDMODE kurtis, kurti sets, trousers, and ethnic wear.',
      schemaType: 'WebPage',
    },
    'stitching-services': {
      path: '/stitching-services',
      title: 'Custom Stitching & Tailoring Services | REDMODE',
      description:
        'Personalized custom stitching, sleeve adjustments, and tailored ethnic fits crafted at REDMODE.',
      schemaType: 'WebPage',
    },
    'privacy-policy': {
      path: '/privacy-policy',
      title: 'Privacy Policy & Data Protection | REDMODE',
      description: 'How REDMODE protects your personal details, order records, and checkout privacy.',
      schemaType: 'WebPage',
    },
    'terms-conditions': {
      path: '/terms-conditions',
      title: 'Terms & Conditions | REDMODE',
      description: 'Website usage terms, pricing, and purchase policies for REDMODE.',
      schemaType: 'WebPage',
    },
    'cancellation-policy': {
      path: '/cancellation-policy',
      title: 'Order Cancellation Policy | REDMODE',
      description: 'Instant pre-dispatch WhatsApp and online order cancellation policy at REDMODE.',
      schemaType: 'WebPage',
    },
    trackyourorder: {
      path: '/trackyourorder',
      title: 'Track Order & Live Courier Status | REDMODE',
      description: 'Track your REDMODE order status and live courier AWB updates online.',
      schemaType: 'WebPage',
    },
  };

  const aliasMap: Record<string, string> = {
    blog: 'blogs',
    'contact-us': 'contact',
    faq: 'faqs',
    sizes: 'size-guide',
    'shipping-delivery': 'shipping-policy',
    shipping: 'shipping-policy',
    returns: 'returns-exchange',
    stitching: 'stitching-services',
    privacy: 'privacy-policy',
    terms: 'terms-conditions',
    cancellation: 'cancellation-policy',
    'track-order': 'trackyourorder',
    'track-your-order': 'trackyourorder',
    trackorder: 'trackyourorder',
    track: 'trackyourorder',
  };

  const pageKey = aliasMap[first] || first;
  if (pageKey && pageKey in staticPages) {
    const pg = staticPages[pageKey];
    const canonicalUrl = `${baseUrl}${pg.path}`;
    return {
      title: pg.title,
      description: pg.description,
      canonicalUrl,
      robots: 'index, follow',
      ogType: 'website',
      ogSiteName: 'REDMODE',
      ogImage: defaultOgImage,
      ogImageAlt: pg.title,
      jsonLd: {
        '@context': 'https://schema.org',
        '@type': pg.schemaType,
        name: pg.title,
        description: pg.description,
        url: canonicalUrl,
      },
    };
  }

  // 5. Default Homepage SEO
  const homeTitle = 'REDMODE — Modern Indian Ethnic Wear | Kurtis, Kurti Sets, Trousers & Jewellery';
  const homeDesc =
    "Shop handcrafted women's Indian ethnic wear at REDMODE. Discover printed & embroidered kurtis, festive kurti sets, tailored cotton trousers, and oxidized jewellery with pan-India delivery.";
  return {
    title: homeTitle,
    description: homeDesc,
    keywords:
      'REDMODE, modern ethnic wear, designer kurtis, women kurti sets, cotton trousers, oxidized jewellery, ethnic wear India',
    canonicalUrl: `${baseUrl}/`,
    robots: 'index, follow',
    ogType: 'website',
    ogSiteName: 'REDMODE',
    ogImage: defaultOgImage,
    ogImageAlt: homeTitle,
    jsonLd: {
      '@context': 'https://schema.org',
      '@type': 'ClothingStore',
      name: 'REDMODE',
      url: baseUrl,
      logo: `${baseUrl}/redmode-icon.svg`,
      image: defaultOgImage,
      description:
        'Modern Indian ethnic wear brand offering kurtis, kurti sets, cotton trousers, and handcrafted jewellery across India.',
      priceRange: '₹₹',
      address: {
        '@type': 'PostalAddress',
        addressCountry: 'IN',
      },
      potentialAction: {
        '@type': 'SearchAction',
        target: `${baseUrl}/search?q={search_term_string}`,
        'query-input': 'required name=search_term_string',
      },
    },
  };
}

/**
 * Injects route-specific <title>, SEO meta tags, OpenGraph / Twitter cards,
 * canonical URL, and Schema.org JSON-LD into the HTML <head> before sending
 * the response to crawlers, WhatsApp/Instagram preview scrapers, and browsers.
 */
export function injectSeoIntoHtml(html: string, seo: ServerSeoPayload): string {
  const safeJsonLd = JSON.stringify(seo.jsonLd).replace(/</g, '\\u003c');

  const metaBlock = [
    `<title>${escapeHtmlAttr(seo.title)}</title>`,
    `<meta name="description" content="${escapeHtmlAttr(seo.description)}" data-seo-managed="true" />`,
    seo.keywords
      ? `<meta name="keywords" content="${escapeHtmlAttr(seo.keywords)}" data-seo-managed="true" />`
      : '',
    `<meta name="robots" content="${escapeHtmlAttr(seo.robots)}" data-seo-managed="true" />`,
    `<link rel="canonical" href="${escapeHtmlAttr(seo.canonicalUrl)}" data-seo-managed="true" />`,
    `<meta property="og:type" content="${escapeHtmlAttr(seo.ogType)}" data-seo-managed="true" />`,
    `<meta property="og:site_name" content="${escapeHtmlAttr(seo.ogSiteName)}" data-seo-managed="true" />`,
    `<meta property="og:locale" content="en_IN" data-seo-managed="true" />`,
    `<meta property="og:url" content="${escapeHtmlAttr(seo.canonicalUrl)}" data-seo-managed="true" />`,
    `<meta property="og:title" content="${escapeHtmlAttr(seo.title)}" data-seo-managed="true" />`,
    `<meta property="og:description" content="${escapeHtmlAttr(seo.description)}" data-seo-managed="true" />`,
    `<meta property="og:image" content="${escapeHtmlAttr(seo.ogImage)}" data-seo-managed="true" />`,
    `<meta property="og:image:alt" content="${escapeHtmlAttr(seo.ogImageAlt)}" data-seo-managed="true" />`,
    seo.ogType === 'product' && seo.productPrice !== undefined
      ? [
          `<meta property="product:price:amount" content="${escapeHtmlAttr(String(seo.productPrice))}" data-seo-managed="true" />`,
          `<meta property="product:price:currency" content="${escapeHtmlAttr(seo.productCurrency || 'INR')}" data-seo-managed="true" />`,
          `<meta property="product:availability" content="${escapeHtmlAttr(seo.productAvailability || 'instock')}" data-seo-managed="true" />`,
          `<meta property="product:brand" content="${escapeHtmlAttr(seo.productBrand || 'REDMODE')}" data-seo-managed="true" />`,
        ].join('\n    ')
      : '',
    `<meta name="twitter:card" content="summary_large_image" data-seo-managed="true" />`,
    `<meta name="twitter:title" content="${escapeHtmlAttr(seo.title)}" data-seo-managed="true" />`,
    `<meta name="twitter:description" content="${escapeHtmlAttr(seo.description)}" data-seo-managed="true" />`,
    `<meta name="twitter:image" content="${escapeHtmlAttr(seo.ogImage)}" data-seo-managed="true" />`,
    `<script id="redmode-schema-jsonld" type="application/ld+json">${safeJsonLd}</script>`,
  ]
    .filter(Boolean)
    .join('\n    ');

  let patched = html;
  // Strip existing static SEO tags so there are never duplicate <title>, canonical, OG, or JSON-LD tags
  patched = patched.replace(/<title>[\s\S]*?<\/title>/gi, '');
  patched = patched.replace(/<meta\s+(?:name|property)="(?:description|keywords|robots|og:[^"]+|twitter:[^"]+|product:[^"]+)"[^>]*\/?>/gi, '');
  patched = patched.replace(/<link\s+rel="canonical"[^>]*\/?>/gi, '');
  patched = patched.replace(/<script[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>/gi, '');

  if (patched.includes('</head>')) {
    return patched.replace('</head>', `    ${metaBlock}\n  </head>`);
  }
  return patched;
}

export function buildSitemapXml(baseUrl: string, products: any[]): string {
  const today = new Date().toISOString().slice(0, 10);

  const staticPaths = [
    { path: '/', priority: '1.0', changefreq: 'daily' },
    { path: '/all-products', priority: '0.95', changefreq: 'daily' },
    { path: '/kurti', priority: '0.9', changefreq: 'daily' },
    { path: '/kurti/printed', priority: '0.85', changefreq: 'daily' },
    { path: '/kurti/embroidered', priority: '0.85', changefreq: 'daily' },
    { path: '/kurti/solids', priority: '0.85', changefreq: 'daily' },
    { path: '/kurti-set', priority: '0.9', changefreq: 'daily' },
    { path: '/trouser', priority: '0.9', changefreq: 'daily' },
    { path: '/trouser/straight-fit', priority: '0.85', changefreq: 'daily' },
    { path: '/trouser/regular-fit', priority: '0.85', changefreq: 'daily' },
    { path: '/jewellery', priority: '0.85', changefreq: 'daily' },
    { path: '/blogs', priority: '0.7', changefreq: 'weekly' },
    { path: '/size-guide', priority: '0.5', changefreq: 'monthly' },
    { path: '/faqs', priority: '0.5', changefreq: 'monthly' },
    { path: '/shipping-policy', priority: '0.4', changefreq: 'monthly' },
    { path: '/returns-exchange', priority: '0.4', changefreq: 'monthly' },
    { path: '/cancellation-policy', priority: '0.4', changefreq: 'monthly' },
    { path: '/privacy-policy', priority: '0.3', changefreq: 'monthly' },
    { path: '/terms-conditions', priority: '0.3', changefreq: 'monthly' },
    { path: '/contact', priority: '0.5', changefreq: 'monthly' },
    { path: '/stitching-services', priority: '0.6', changefreq: 'monthly' },
  ];

  const liveProducts = products.filter((p) => p && p.published !== false && (p.seo?.urlSlug || p.slug || p.id));

  const urlEntries = [
    ...staticPaths.map(
      (u) =>
        `  <url>\n    <loc>${escapeXml(baseUrl + u.path)}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>${u.changefreq}</changefreq>\n    <priority>${u.priority}</priority>\n  </url>`
    ),
    ...liveProducts.map((p) => {
      const slug = encodeURIComponent(getProductSlug(p));
      const lastmod = p.updatedAt ? String(p.updatedAt).slice(0, 10) : today;
      const imgCandidate = p.mainImage || (Array.isArray(p.images) ? p.images[0] : '');
      const imgUrl =
        imgCandidate && !String(imgCandidate).startsWith('data:') && !String(imgCandidate).startsWith('__img_ref:')
          ? resolveAbsoluteSeoImageUrl(imgCandidate, baseUrl)
          : '';
      const imageXml = imgUrl
        ? `\n    <image:image>\n      <image:loc>${escapeXml(imgUrl)}</image:loc>\n      <image:title>${escapeXml(String(p.name || 'REDMODE Ethnic Wear'))}</image:title>\n    </image:image>`
        : '';
      return `  <url>\n    <loc>${escapeXml(`${baseUrl}/product/${slug}`)}</loc>\n    <lastmod>${lastmod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.85</priority>${imageXml}\n  </url>`;
    }),
  ];

  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${urlEntries.join('\n')}\n</urlset>\n`;
}

export function buildGoogleMerchantFeedXml(baseUrl: string, products: any[]): string {
  const liveProducts = products.filter((p) => p && p.published !== false && (p.id || p.slug) && p.name);

  const itemsXml = liveProducts
    .map((p) => {
      const id = String(p.sku || p.id).trim();
      const slug = encodeURIComponent(getProductSlug(p));
      const link = `${baseUrl}/product/${slug}`;
      const title = String(p.seo?.title || p.name).trim().slice(0, 150);
      const description = String(p.description || buildProductDescription(p)).trim().slice(0, 5000);
      const rawImgs = [
        p.mainImage,
        ...(Array.isArray(p.images) ? p.images : []),
      ].filter((u) => typeof u === 'string' && u.trim() && !u.startsWith('data:') && !u.startsWith('__img_ref:'));
      const absImgs = Array.from(new Set(rawImgs.map((u) => resolveAbsoluteSeoImageUrl(u, baseUrl))));
      const imageLink = absImgs[0] || `${baseUrl}${DEFAULT_OG_IMAGE_PATH}`;
      const additionalImages = absImgs.slice(1, 5);

      const priceNum = Number(p.price || 0);
      const mrpNum = Number(p.mrp || 0);
      const hasSale = mrpNum > priceNum && priceNum > 0;
      const gPrice = hasSale ? `${mrpNum.toFixed(2)} INR` : `${priceNum.toFixed(2)} INR`;
      const gSalePrice = hasSale ? `${priceNum.toFixed(2)} INR` : '';

      const inStock = getProductTotalStock(p) > 0;
      const availability = inStock ? 'in_stock' : 'out_of_stock';
      const catLower = String(p.category || '').toLowerCase();
      const googleCategory = catLower.includes('jewel')
        ? 'Apparel & Accessories > Jewelry'
        : catLower.includes('trouser')
        ? 'Apparel & Accessories > Clothing > Pants'
        : 'Apparel & Accessories > Clothing > Traditional & Ceremonial Clothing';
      const productType = [p.category, p.subcategory].filter(Boolean).join(' > ') || 'Indian Ethnic Wear';
      const color = String(p.color || p.colorOptions?.[0]?.name || '').trim();
      const sizes = Array.isArray(p.sizes) ? p.sizes.join('/') : '';

      return [
        '    <item>',
        `      <g:id>${escapeXml(id)}</g:id>`,
        `      <g:title>${escapeXml(title)}</g:title>`,
        `      <g:description>${escapeXml(description)}</g:description>`,
        `      <g:link>${escapeXml(link)}</g:link>`,
        `      <g:image_link>${escapeXml(imageLink)}</g:image_link>`,
        ...additionalImages.map(
          (img) => `      <g:additional_image_link>${escapeXml(img)}</g:additional_image_link>`
        ),
        `      <g:availability>${availability}</g:availability>`,
        `      <g:price>${escapeXml(gPrice)}</g:price>`,
        gSalePrice ? `      <g:sale_price>${escapeXml(gSalePrice)}</g:sale_price>` : '',
        `      <g:condition>new</g:condition>`,
        `      <g:brand>${escapeXml(String(p.brand || 'REDMODE'))}</g:brand>`,
        `      <g:google_product_category>${escapeXml(googleCategory)}</g:google_product_category>`,
        `      <g:product_type>${escapeXml(productType)}</g:product_type>`,
        `      <g:gender>female</g:gender>`,
        `      <g:age_group>adult</g:age_group>`,
        color ? `      <g:color>${escapeXml(color)}</g:color>` : '',
        sizes ? `      <g:size>${escapeXml(sizes)}</g:size>` : '',
        `      <g:identifier_exists>no</g:identifier_exists>`,
        '    </item>',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n  <channel>\n    <title>REDMODE Product Feed</title>\n    <link>${escapeXml(baseUrl)}</link>\n    <description>Official Google Merchant Center product feed for REDMODE Modern Indian Ethnic Wear.</description>\n${itemsXml}\n  </channel>\n</rss>\n`;
}
