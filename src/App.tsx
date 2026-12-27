import React, { useEffect, useRef, useCallback, useState, lazy, Suspense } from 'react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import { StoreProvider, useStore } from './context/StoreContext';
import { verifyAdminSession } from './utils/authSession';
import { Category } from './types';
import { Header } from './components/Header';
import { HomeView } from './components/HomeView';
import { CartDrawer } from './components/CartDrawer';
import { LoginModal } from './components/LoginModal';
import { Footer } from './components/Footer';
import { AdminSessionExpiredModal } from './components/admin/AdminSessionExpiredModal';
import { SeoManager } from './components/SeoManager';
import { resolveCanonicalPath } from './utils/seo';
import { useNavigationAnalytics } from './hooks/useNavigationAnalytics';

const CHUNK_RELOAD_KEY = 'redmode_chunk_reload_attempted';

const isChunkLoadError = (err: unknown): boolean => {
  const msg = String((err as any)?.message || err || '');
  return (
    msg.includes('Failed to fetch dynamically imported module') ||
    msg.includes('Importing a module script failed') ||
    msg.includes('Loading chunk') ||
    msg.includes('ChunkLoadError')
  );
};

function lazyWithRetry<T extends React.ComponentType<any>>(
  factory: () => Promise<{ default: T }>
): React.LazyExoticComponent<T> {
  return lazy(async () => {
    try {
      const mod = await factory();
      try {
        sessionStorage.removeItem(CHUNK_RELOAD_KEY);
      } catch {}
      return mod;
    } catch (firstErr) {
      if (!isChunkLoadError(firstErr)) throw firstErr;
      await new Promise((resolve) => setTimeout(resolve, 250));
      try {
        const mod = await factory();
        try {
          sessionStorage.removeItem(CHUNK_RELOAD_KEY);
        } catch {}
        return mod;
      } catch (retryErr) {
        if (isChunkLoadError(retryErr) && typeof window !== 'undefined') {
          let alreadyReloaded = false;
          try {
            alreadyReloaded = sessionStorage.getItem(CHUNK_RELOAD_KEY) === '1';
            if (!alreadyReloaded) sessionStorage.setItem(CHUNK_RELOAD_KEY, '1');
          } catch {}
          if (!alreadyReloaded) {
            window.location.reload();
            return new Promise<{ default: T }>(() => {});
          }
        }
        throw retryErr;
      }
    }
  });
}

interface RouteErrorBoundaryProps {
  children?: React.ReactNode;
  resetKey?: string;
}

interface RouteErrorBoundaryState {
  hasError: boolean;
}

class RouteErrorBoundary extends React.Component<
  RouteErrorBoundaryProps,
  RouteErrorBoundaryState
> {
  declare props: Readonly<RouteErrorBoundaryProps>;
  declare state: RouteErrorBoundaryState;
  declare setState: (state: Partial<RouteErrorBoundaryState>) => void;

  constructor(props: RouteErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false };
  }

  static getDerivedStateFromError(): RouteErrorBoundaryState {
    return { hasError: true };
  }

  componentDidUpdate(prevProps: RouteErrorBoundaryProps) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-[55vh] w-full flex flex-col items-center justify-center p-8 bg-white text-center space-y-4">
          <p className="text-sm font-medium text-zinc-800">
            This page could not be loaded right now.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="px-5 py-2.5 bg-zinc-950 text-white text-xs font-semibold uppercase tracking-[0.18em] hover:bg-zinc-800 transition cursor-pointer"
          >
            Reload Page
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// Lazy-loaded routes & heavy modules to keep storefront initial bundle fast and lightweight
const ProductDetail = lazyWithRetry(() =>
  import('./components/ProductDetail').then((m) => ({ default: m.ProductDetail }))
);
const Checkout = lazyWithRetry(() =>
  import('./components/Checkout').then((m) => ({ default: m.Checkout }))
);
const TrackOrder = lazyWithRetry(() =>
  import('./components/TrackOrder').then((m) => ({ default: m.TrackOrder }))
);
const MyAccount = lazyWithRetry(() =>
  import('./components/MyAccount').then((m) => ({ default: m.MyAccount }))
);
const ContactUs = lazyWithRetry(() =>
  import('./components/ContactUs').then((m) => ({ default: m.ContactUs }))
);
const Catalogue = lazyWithRetry(() =>
  import('./components/Catalogue').then((m) => ({ default: m.Catalogue }))
);
const AllProductsPage = lazyWithRetry(() =>
  import('./components/AllProductsPage').then((m) => ({ default: m.AllProductsPage }))
);
const Blogs = lazyWithRetry(() =>
  import('./components/Blogs').then((m) => ({ default: m.Blogs }))
);
const WishlistView = lazyWithRetry(() =>
  import('./components/WishlistView').then((m) => ({ default: m.WishlistView }))
);
const SearchModal = lazyWithRetry(() =>
  import('./components/SearchModal').then((m) => ({ default: m.SearchModal }))
);
const AdminPanel = lazyWithRetry(() =>
  import('./components/admin/AdminPanel').then((m) => ({ default: m.AdminPanel }))
);
const AdminLoginGate = lazyWithRetry(() =>
  import('./components/admin/AdminLoginGate').then((m) => ({ default: m.AdminLoginGate }))
);
const PrivacyPolicy = lazyWithRetry(() =>
  import('./components/PrivacyPolicy').then((m) => ({ default: m.PrivacyPolicy }))
);
const TermsAndConditions = lazyWithRetry(() =>
  import('./components/TermsAndConditions').then((m) => ({ default: m.TermsAndConditions }))
);
const CancellationPolicy = lazyWithRetry(() =>
  import('./components/CancellationPolicy').then((m) => ({ default: m.CancellationPolicy }))
);
const ShippingPolicy = lazyWithRetry(() =>
  import('./components/ShippingPolicy').then((m) => ({ default: m.ShippingPolicy }))
);
const ReturnsExchange = lazyWithRetry(() =>
  import('./components/ReturnsExchange').then((m) => ({ default: m.ReturnsExchange }))
);
const StitchingServices = lazyWithRetry(() =>
  import('./components/StitchingServices').then((m) => ({ default: m.StitchingServices }))
);
const SizeGuide = lazyWithRetry(() =>
  import('./components/SizeGuide').then((m) => ({ default: m.SizeGuide }))
);
const FAQs = lazyWithRetry(() =>
  import('./components/FAQs').then((m) => ({ default: m.FAQs }))
);

const RouteLoadingFallback: React.FC = () => (
  <div className="min-h-[55vh] w-full flex flex-col items-center justify-center p-8 bg-white">
    <div className="w-8 h-8 border-2 border-zinc-200 border-t-[#D91E2A] rounded-full animate-spin mb-3" />
    <span className="text-[11px] font-medium uppercase tracking-[0.2em] text-zinc-400">
      Loading
    </span>
  </div>
);

// Option 1: Ultra-Fast Micro Dissolve (200ms) - Clean, instantaneous feel, zero lag
const microDissolveVariants = {
  initial: { opacity: 0 },
  animate: {
    opacity: 1,
    transition: { duration: 0.2, ease: 'easeOut' },
  },
  exit: {
    opacity: 0,
    transition: { duration: 0.12, ease: 'easeIn' },
  },
};

interface AdminFirestoreGuardProps {
  onUnauthorizedRedirect: () => void;
}

/**
 * Dedicated Authentication Guard for AdminPanel:
 * Strictly verifies the administrator's server-signed session token and role/status
 * before rendering AdminPanel. If unauthorized, redirects to the storefront homepage.
 */
const AdminFirestoreGuard: React.FC<AdminFirestoreGuardProps> = ({ onUnauthorizedRedirect }) => {
  const { isAdminAuthenticated, currentAdminUser, expireAdminSession } = useStore();
  const [authStatus, setAuthStatus] = useState<'checking' | 'authorized' | 'reconnecting' | 'unauthorized'>('checking');
  const [retryCounter, setRetryCounter] = useState(0);

  useEffect(() => {
    let isSubscribed = true;

    async function verifyAdminAuthorization() {
      // 1. If not logged in as admin in state, immediately redirect to homepage
      if (!isAdminAuthenticated || !currentAdminUser || !currentAdminUser.id) {
        if (isSubscribed) {
          setAuthStatus('unauthorized');
          onUnauthorizedRedirect();
        }
        return;
      }

      const validAdminRoles = ['Super Admin', 'Admin', 'Listing Admin', 'Listing + Label Admin', 'Label Admin'];
      if (
        !currentAdminUser.role ||
        !validAdminRoles.includes(currentAdminUser.role) ||
        currentAdminUser.status !== 'active'
      ) {
        if (isSubscribed) {
          setAuthStatus('unauthorized');
          onUnauthorizedRedirect();
        }
        return;
      }

      // 2. Verify cryptographic admin session with backend (with retry on temporary network/5xx errors)
      for (let attempt = 0; attempt < 3; attempt++) {
        const result = await verifyAdminSession();
        if (!isSubscribed) return;

        if (result.status === 'unauthorized') {
          setAuthStatus('unauthorized');
          expireAdminSession(result.reason || 'token_invalidated', false);
          return;
        }

        if (result.status === 'authenticated' && result.user?.role && validAdminRoles.includes(result.user.role)) {
          setAuthStatus('authorized');
          return;
        }

        // Transient network error / server restart: retry before showing reconnecting notice
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
        }
      }

      // Temporary network outage: DO NOT log the admin out or redirect away
      if (isSubscribed) {
        setAuthStatus('reconnecting');
      }
    }

    verifyAdminAuthorization();

    return () => {
      isSubscribed = false;
    };
  }, [isAdminAuthenticated, currentAdminUser, onUnauthorizedRedirect, expireAdminSession, retryCounter]);

  if (authStatus === 'checking') {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex flex-col items-center justify-center p-6 text-zinc-900">
        <div className="w-full max-w-[380px] bg-white rounded-2xl border border-zinc-200/90 shadow-lg p-6 text-center">
          <div className="mb-2">
            <span className="font-display text-base font-extrabold tracking-[0.18em] uppercase select-none">
              <span className="text-[#D91E2A]">RED</span>
              <span className="text-zinc-900">MODE</span>
            </span>
          </div>
          <h2 className="text-sm font-semibold text-zinc-900">
            Loading Admin Dashboard...
          </h2>
          <p className="text-xs text-zinc-500 mt-1">
            Verifying administrator session
          </p>
        </div>
      </div>
    );
  }

  if (authStatus === 'reconnecting') {
    return (
      <div className="min-h-screen bg-[#F8F9FA] flex flex-col items-center justify-center p-6 text-zinc-900">
        <div className="w-full max-w-[400px] bg-white rounded-2xl border border-zinc-200/90 shadow-lg p-6 text-center space-y-3">
          <div>
            <span className="font-display text-base font-extrabold tracking-[0.18em] uppercase select-none">
              <span className="text-[#D91E2A]">RED</span>
              <span className="text-zinc-900">MODE</span>
            </span>
          </div>
          <h2 className="text-sm font-semibold text-zinc-900">
            Temporarily Unable to Reach Server
          </h2>
          <p className="text-xs text-zinc-500 leading-relaxed">
            A network interruption or server restart occurred. Your admin session has not been cleared.
          </p>
          <button
            type="button"
            onClick={() => {
              setAuthStatus('checking');
              setRetryCounter((c) => c + 1);
            }}
            className="w-full py-2.5 px-4 bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-semibold rounded-xl transition cursor-pointer"
          >
            Retry Connection
          </button>
        </div>
      </div>
    );
  }

  if (authStatus === 'authorized') {
    return (
      <Suspense fallback={<RouteLoadingFallback />}>
        <AdminPanel />
      </Suspense>
    );
  }

  return null;
};

const StoreContent: React.FC = () => {
  const {
    activeView,
    setActiveView,
    selectedProductId,
    setSelectedProductId,
    selectedCategorySlug,
    setSelectedCategorySlug,
    selectedSubcategorySlug,
    setSelectedSubcategorySlug,
    isLoginOpen,
    setIsLoginOpen,
    setIsCartOpen,
    categories,
    products,
    isAdminAuthenticated,
    isAdminAuthChecking,
    adminConnectionError,
    retryAdminSessionCheck,
  } = useStore();

  // Track navigation across view changes in StoreContent and push events to analytics service
  useNavigationAnalytics();

  const shouldReduceMotion = useReducedMotion();

  // Flag to avoid redundant pushState when navigation originates from popstate (back/forward)
  const isPopStateNavigation = useRef(false);

  // Helper to match category by slug or name (including plural/singular variations like kurti/kurtis)
  const findCategory = useCallback(
    (slugOrName: string) => {
      const clean = slugOrName.toLowerCase().trim();
      const singular = clean.endsWith('s') ? clean.slice(0, -1) : clean;

      return categories.find((cat) => {
        const catSlug = cat.slug.toLowerCase().trim();
        const catName = cat.name.toLowerCase().trim();
        const catSlugSingular = catSlug.endsWith('s') ? catSlug.slice(0, -1) : catSlug;
        const catNameSingular = catName.endsWith('s') ? catName.slice(0, -1) : catName;

        return (
          catSlug === clean ||
          catName === clean ||
          catSlugSingular === singular ||
          catNameSingular === singular ||
          catSlug.includes(clean) ||
          clean.includes(catSlug)
        );
      });
    },
    [categories]
  );

  // Helper to match subcategory by slug or name
  const findSubcategory = useCallback((cat: Category, subSlugOrName: string) => {
    if (!cat.subcategories || cat.subcategories.length === 0) return null;
    const clean = subSlugOrName.toLowerCase().trim();
    const singular = clean.endsWith('s') ? clean.slice(0, -1) : clean;

    return cat.subcategories.find((sub) => {
      const subSlug = sub.slug.toLowerCase().trim();
      const subName = sub.name.toLowerCase().trim();
      const subSlugSingular = subSlug.endsWith('s') ? subSlug.slice(0, -1) : subSlug;
      const subNameSingular = subName.endsWith('s') ? subName.slice(0, -1) : subName;

      return (
        subSlug === clean ||
        subName === clean ||
        subSlugSingular === singular ||
        subNameSingular === singular
      );
    });
  }, []);

  // Sync a URL path into the application view state
  const syncPathToState = useCallback(
    (pathname: string) => {
      if (typeof window === 'undefined') return;

      let decodedPath = pathname;
      try {
        decodedPath = decodeURIComponent(pathname);
      } catch {
        decodedPath = pathname;
      }
      const segments = decodedPath
        .toLowerCase()
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(Boolean);

      // Root URL / or /home -> Home View
      if (segments.length === 0 || segments[0] === 'home') {
        setIsLoginOpen(false);
        setSelectedCategorySlug(null);
        setSelectedSubcategorySlug(null);
        setSelectedProductId(null);
        setActiveView('home');
        return;
      }

      const first = segments[0];
      const second = segments[1];

      // 1. Modals & Drawer Overlays
      if (first === 'login' || first === 'signin') {
        setIsLoginOpen(true);
        return;
      }

      if (first === 'cart') {
        setIsCartOpen(true);
        return;
      }

      // 2. Specific Page Views
      if (first === 'contact' || first === 'contact-us') {
        setIsLoginOpen(false);
        setActiveView('contact');
        return;
      }

      if (first === 'checkout') {
        setIsLoginOpen(false);
        setActiveView('checkout');
        return;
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
        setIsLoginOpen(false);
        setActiveView('track-order');
        return;
      }

      if (first === 'account' || first === 'my-account') {
        setIsLoginOpen(false);
        setActiveView('account');
        return;
      }

      if (first === 'wishlist') {
        setIsLoginOpen(false);
        setActiveView('wishlist');
        return;
      }

      if (first === 'blogs' || first === 'blog') {
        setIsLoginOpen(false);
        setActiveView('blogs');
        return;
      }

      if (first === 'search') {
        setIsLoginOpen(false);
        setActiveView('search');
        return;
      }

      if (first === 'privacy-policy' || first === 'privacy') {
        setIsLoginOpen(false);
        setActiveView('privacy-policy');
        return;
      }

      if (first === 'terms-conditions' || first === 'terms') {
        setIsLoginOpen(false);
        setActiveView('terms-conditions');
        return;
      }

      if (first === 'cancellation-policy' || first === 'cancellation') {
        setIsLoginOpen(false);
        setActiveView('cancellation-policy');
        return;
      }

      if (first === 'shipping-policy' || first === 'shipping-delivery' || first === 'shipping') {
        setIsLoginOpen(false);
        setActiveView('shipping-delivery');
        return;
      }

      if (first === 'returns-exchange' || first === 'returns') {
        setIsLoginOpen(false);
        setActiveView('returns-exchange');
        return;
      }

      if (first === 'stitching-services' || first === 'stitching') {
        setIsLoginOpen(false);
        setActiveView('stitching-services');
        return;
      }

      if (first === 'size-guide' || first === 'sizes') {
        setIsLoginOpen(false);
        setActiveView('size-guide');
        return;
      }

      if (first === 'faqs' || first === 'faq') {
        setIsLoginOpen(false);
        setActiveView('faqs');
        return;
      }

      if (
        first === 'admin' ||
        first === 'admin-panel' ||
        first === 'adminpanel' ||
        first === 'admin_panel' ||
        first === 'admin panel' ||
        first === 'dashboard' ||
        first === 'admin-login' ||
        first === 'adminlogin'
      ) {
        setIsLoginOpen(false);
        setActiveView('admin');
        return;
      }

      // 3. Product Detail (/product/:id or /p/:id)
      if (first === 'product' || first === 'p') {
        if (second) {
          const foundProduct = products.find(
            (p) =>
              p.id.toLowerCase() === second.toLowerCase() ||
              p.slug.toLowerCase() === second.toLowerCase() ||
              (p.seo?.urlSlug && p.seo.urlSlug.toLowerCase() === second.toLowerCase())
          );
          setSelectedProductId(foundProduct ? foundProduct.id : second);
          setIsLoginOpen(false);
          setActiveView('product-detail');
          return;
        }
      }

      // 4. Dedicated All Products Page (/all-products) & Catalogue (/catalogue or /shop)
      if (first === 'all-products' || (first === 'products' && !second)) {
        setSelectedCategorySlug(null);
        setSelectedSubcategorySlug(null);
        setSelectedProductId(null);
        setIsLoginOpen(false);
        setActiveView('all-products');
        return;
      }

      if (first === 'catalogue' || first === 'catalog' || first === 'shop' || first === 'products') {
        if (second) {
          const matchedCat = findCategory(second);
          if (matchedCat) {
            setSelectedCategorySlug(matchedCat.slug);
            const subCat = segments[2] ? findSubcategory(matchedCat, segments[2]) : null;
            setSelectedSubcategorySlug(subCat ? subCat.slug : null);
            setIsLoginOpen(false);
            setActiveView('catalogue');
            return;
          }
        }
        setSelectedCategorySlug(null);
        setSelectedSubcategorySlug(null);
        setIsLoginOpen(false);
        setActiveView('all-products');
        return;
      }

      // 5. Category Direct Slug (e.g. /kurti, /kurtis, /trouser, /kurti/printed)
      const matchedCategory = findCategory(first);
      if (matchedCategory) {
        setSelectedCategorySlug(matchedCategory.slug);
        const subCat = second ? findSubcategory(matchedCategory, second) : null;
        setSelectedSubcategorySlug(subCat ? subCat.slug : null);
        setSelectedProductId(null);
        setIsLoginOpen(false);
        setActiveView('catalogue');
        return;
      }

      // 6. Direct product match by id or slug
      const directProduct = products.find(
        (p) =>
          p.id.toLowerCase() === first.toLowerCase() ||
          p.slug.toLowerCase() === first.toLowerCase() ||
          (p.seo?.urlSlug && p.seo.urlSlug.toLowerCase() === first.toLowerCase())
      );
      if (directProduct) {
        setSelectedProductId(directProduct.id);
        setIsLoginOpen(false);
        setActiveView('product-detail');
        return;
      }

      // Fallback: Default to Home
      setActiveView('home');
    },
    [
      categories,
      products,
      findCategory,
      findSubcategory,
      setActiveView,
      setSelectedCategorySlug,
      setSelectedSubcategorySlug,
      setSelectedProductId,
      setIsLoginOpen,
      setIsCartOpen,
    ]
  );

  // Derive the canonical URL path for the current app state via centralized SEO utility
  const getCanonicalPath = useCallback((): string => {
    const prod =
      activeView === 'product-detail' && selectedProductId
        ? products.find((p) => p.id === selectedProductId) || null
        : null;
    return resolveCanonicalPath({
      activeView,
      isLoginOpen,
      selectedCategorySlug,
      selectedSubcategorySlug,
      selectedProductId,
      product: prod,
    });
  }, [
    isLoginOpen,
    activeView,
    selectedCategorySlug,
    selectedSubcategorySlug,
    selectedProductId,
    products,
  ]);

  // Stable ref to latest syncPathToState so effects don't re-run and overwrite view state on internal updates
  const syncPathToStateRef = useRef(syncPathToState);
  useEffect(() => {
    syncPathToStateRef.current = syncPathToState;
  }, [syncPathToState]);

  // Direct URL on first load: sync path to activeView ONLY once on mount if user arrived directly at /kurti, /login, /product/..., etc.
  const hasInitializedPathRef = useRef(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (hasInitializedPathRef.current) return;
    hasInitializedPathRef.current = true;

    const initialPath = window.location.pathname;
    if (initialPath && initialPath !== '/') {
      isPopStateNavigation.current = true;
      syncPathToStateRef.current(initialPath);
    } else {
      // Visiting redmode.in or / MUST always open customer homepage, never admin
      setActiveView('home');
      setSelectedProductId(null);
      setSelectedCategorySlug(null);
      setSelectedSubcategorySlug(null);
    }
  }, [setActiveView, setSelectedProductId, setSelectedCategorySlug, setSelectedSubcategorySlug]);

  // Browser Back / Forward popstate event listener: triggers when user uses browser back or forward buttons
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const handlePopState = () => {
      isPopStateNavigation.current = true;
      syncPathToStateRef.current(window.location.pathname);
    };

    window.addEventListener('popstate', handlePopState);
    return () => {
      window.removeEventListener('popstate', handlePopState);
    };
  }, []);

  // Sync in-app clicks & state changes to browser URL bar via pushState
  useEffect(() => {
    if (typeof window === 'undefined') return;

    if (isPopStateNavigation.current) {
      isPopStateNavigation.current = false;
      return;
    }

    const targetPath = getCanonicalPath();
    const currentPath = window.location.pathname;

    if (currentPath !== targetPath) {
      window.history.pushState({ path: targetPath }, '', targetPath);
    }
  }, [getCanonicalPath]);

  // Scroll to top whenever activeView, product or subcategory changes
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [activeView, selectedProductId, selectedSubcategorySlug]);

  // Distinct key for view changes
  const viewKey =
    activeView === 'product-detail'
      ? `pdp-${selectedProductId || '0'}`
      : activeView === 'catalogue'
      ? `cat-${selectedCategorySlug || 'all'}-${selectedSubcategorySlug || 'all'}`
      : activeView;

  // STRICT ADMIN ISOLATION & FIRESTORE AUTHENTICATION GUARD:
  // Strictly verify the user's role in Firestore before rendering AdminPanel.
  // If a user is not logged in as 'admin', force a redirect to the storefront homepage even if they visit /admin.
  const handleForceRedirectToHome = useCallback(() => {
    setActiveView('home');
    if (typeof window !== 'undefined') {
      window.history.replaceState({ path: '/' }, '', '/');
    }
  }, [setActiveView]);

  if (activeView === 'admin') {
    // Wait for initial server session bootstrap before flashing login gate on reload/restart
    if (isAdminAuthChecking) {
      return (
        <>
          <SeoManager />
          <div className="min-h-screen bg-[#F8F9FA] flex flex-col items-center justify-center p-6 text-zinc-900">
            <div className="w-full max-w-[380px] bg-white rounded-2xl border border-zinc-200/90 shadow-lg p-6 text-center">
              <div className="mb-2">
                <span className="font-display text-base font-extrabold tracking-[0.18em] uppercase select-none">
                  <span className="text-[#D91E2A]">RED</span>
                  <span className="text-zinc-900">MODE</span>
                </span>
              </div>
              <h2 className="text-sm font-semibold text-zinc-900">
                Restoring Admin Session...
              </h2>
              <p className="text-xs text-zinc-500 mt-1">
                Verifying your session with the server
              </p>
            </div>
          </div>
        </>
      );
    }

    // Transient network interruption during session bootstrap: do NOT kick out to login gate
    if (!isAdminAuthenticated && adminConnectionError) {
      return (
        <>
          <SeoManager />
          <div className="min-h-screen bg-[#F8F9FA] flex flex-col items-center justify-center p-6 text-zinc-900">
            <div className="w-full max-w-[400px] bg-white rounded-2xl border border-zinc-200/90 shadow-lg p-6 text-center space-y-3">
              <div>
                <span className="font-display text-base font-extrabold tracking-[0.18em] uppercase select-none">
                  <span className="text-[#D91E2A]">RED</span>
                  <span className="text-zinc-900">MODE</span>
                </span>
              </div>
              <h2 className="text-sm font-semibold text-zinc-900">
                Reconnecting to Admin Server
              </h2>
              <p className="text-xs text-zinc-500 leading-relaxed">{adminConnectionError}</p>
              <button
                type="button"
                onClick={() => void retryAdminSessionCheck()}
                className="w-full py-2.5 px-4 bg-zinc-900 hover:bg-zinc-800 text-white text-xs font-semibold rounded-xl transition cursor-pointer"
              >
                Retry Connection
              </button>
            </div>
          </div>
        </>
      );
    }

    // If not authenticated, show the secure Admin Login Gate + Session Expired modal if triggered
    if (!isAdminAuthenticated) {
      return (
        <>
          <SeoManager />
          <Suspense fallback={<RouteLoadingFallback />}>
            <AdminLoginGate />
          </Suspense>
          <AdminSessionExpiredModal />
        </>
      );
    }

    // Once logged in, verify role before rendering AdminPanel
    return (
      <>
        <SeoManager />
        <AdminFirestoreGuard onUnauthorizedRedirect={handleForceRedirectToHome} />
        <AdminSessionExpiredModal />
      </>
    );
  }

  const renderActiveView = () => {
    switch (activeView) {
      case 'home':
        return <HomeView />;
      case 'all-products':
        return <AllProductsPage />;
      case 'catalogue':
        return <Catalogue />;
      case 'product-detail':
        return <ProductDetail />;
      case 'checkout':
        return <Checkout />;
      case 'track-order':
        return <TrackOrder />;
      case 'account':
        return <MyAccount />;
      case 'contact':
      case 'contact-us':
        return <ContactUs />;
      case 'blogs':
        return <Blogs />;
      case 'wishlist':
        return <WishlistView />;
      case 'search':
        return <SearchModal asPageView />;
      case 'privacy-policy':
        return <PrivacyPolicy />;
      case 'terms-conditions':
        return <TermsAndConditions />;
      case 'cancellation-policy':
        return <CancellationPolicy />;
      case 'shipping-delivery':
        return <ShippingPolicy />;
      case 'returns-exchange':
        return <ReturnsExchange />;
      case 'stitching-services':
        return <StitchingServices />;
      case 'size-guide':
        return <SizeGuide />;
      case 'faqs':
        return <FAQs />;
      default:
        return <HomeView />;
    }
  };

  return (
    <div className="min-h-screen bg-white flex flex-col font-sans text-zinc-900 selection:bg-zinc-900 selection:text-white">
      {/* Dynamic SEO Meta Tags & Structured Data */}
      <SeoManager />

      {/* Header with Logo, Navigation & Catalogue Dropdown */}
      <Header />

      {/* Main View Router with Instant Micro Dissolve */}
      <main className="flex-1 flex flex-col w-full relative">
        <AnimatePresence mode="sync" initial={false}>
          <motion.div
            key={viewKey}
            variants={shouldReduceMotion ? undefined : microDissolveVariants}
            initial={shouldReduceMotion ? undefined : 'initial'}
            animate={shouldReduceMotion ? undefined : 'animate'}
            exit={shouldReduceMotion ? undefined : 'exit'}
            className="w-full flex-1 flex flex-col"
          >
            <RouteErrorBoundary resetKey={viewKey}>
              <Suspense fallback={<RouteLoadingFallback />}>
                {renderActiveView()}
              </Suspense>
            </RouteErrorBoundary>
          </motion.div>
        </AnimatePresence>
      </main>

      {/* Global Modals & Drawers */}
      <CartDrawer />
      <LoginModal />
      <AdminSessionExpiredModal />

      {/* Footer */}
      <Footer />
    </div>
  );
};

export default function App() {
  return (
    <StoreProvider>
      <StoreContent />
    </StoreProvider>
  );
}
