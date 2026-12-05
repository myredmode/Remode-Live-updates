import React, { useEffect, useState } from 'react';
import { Clock, ShieldAlert, ArrowRight, ArrowLeft, RefreshCw, LogOut } from 'lucide-react';
import { useStore } from '../../context/StoreContext';

function formatCountdown(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export const AdminSessionExpiredModal: React.FC = () => {
  const {
    isAdminSessionExpired,
    adminSessionExpiredReason,
    adminSessionMeta,
    adminSessionWarningSeconds,
    continueAdminSession,
    adminLogout,
    dismissAdminSessionExpired,
    setActiveView,
  } = useStore();

  const [isExtending, setIsExtending] = useState(false);

  useEffect(() => {
    if (!isAdminSessionExpired) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        dismissAdminSessionExpired();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAdminSessionExpired, dismissAdminSessionExpired]);

  // 1. Pre-Expiry Warning Modal (shown only when session is within warning window and server can extend)
  if (!isAdminSessionExpired && adminSessionWarningSeconds !== null && adminSessionWarningSeconds > 0) {
    const handleContinue = async () => {
      if (isExtending) return;
      setIsExtending(true);
      try {
        await continueAdminSession();
      } finally {
        setIsExtending(false);
      }
    };

    const policyLabel = adminSessionMeta?.keepSignedIn
      ? 'Persistent Session (24h Inactivity · 7d Max)'
      : 'Standard Session (30m Inactivity · 8h Max)';

    return (
      <div
        className="fixed inset-0 z-[100] bg-zinc-950/50 backdrop-blur-xs flex items-center justify-center p-4"
        role="dialog"
        aria-modal="true"
        aria-labelledby="admin-session-warning-title"
      >
        <div className="w-full max-w-[420px] bg-white rounded-2xl border border-zinc-200 shadow-2xl overflow-hidden">
          <div className="px-6 pt-5 pb-4 bg-white border-b border-zinc-100 flex items-center justify-between">
            <div>
              <span className="font-display text-base font-extrabold tracking-[0.18em] uppercase select-none block">
                <span className="text-[#D91E2A]">RED</span>
                <span className="text-zinc-900">MODE</span>
              </span>
              <span className="text-[11px] font-medium text-zinc-500">
                Session Security Notice
              </span>
            </div>
            <div className="w-10 h-10 rounded-xl bg-amber-50 border border-amber-200 text-amber-700 flex items-center justify-center shrink-0">
              <Clock className="w-5 h-5" />
            </div>
          </div>

          <div className="p-6 space-y-4">
            <div className="space-y-1.5">
              <h2
                id="admin-session-warning-title"
                className="text-base font-semibold text-zinc-900 tracking-tight"
              >
                Your Admin Session Will Expire Soon
              </h2>
              <p className="text-xs text-zinc-600 leading-relaxed">
                For your security, you will be signed out in{' '}
                <strong className="text-zinc-900 tabular-nums">
                  {formatCountdown(adminSessionWarningSeconds)}
                </strong>{' '}
                unless you continue your session.
              </p>
            </div>

            <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/80 text-[11px] text-zinc-600 flex items-center justify-between gap-2">
              <span className="font-medium text-zinc-500">Active Policy</span>
              <span className="font-semibold text-zinc-900 text-right">{policyLabel}</span>
            </div>

            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={handleContinue}
                disabled={isExtending}
                className="flex-1 py-2.5 px-4 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-60 text-white text-xs font-semibold rounded-xl transition flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isExtending ? 'animate-spin' : ''}`} />
                <span>{isExtending ? 'Verifying...' : 'Stay Signed In'}</span>
              </button>
              <button
                type="button"
                onClick={() => adminLogout()}
                className="py-2.5 px-3.5 bg-white hover:bg-zinc-50 border border-zinc-200 text-zinc-700 text-xs font-medium rounded-xl transition inline-flex items-center gap-1.5 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Sign Out</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // 2. Confirmed Session Expired Modal
  if (!isAdminSessionExpired) return null;

  const reason = adminSessionExpiredReason || 'token_invalidated';
  const wasPersistent = Boolean(adminSessionMeta?.keepSignedIn);

  const getCopy = () => {
    switch (reason) {
      case 'inactivity':
        return {
          title: 'Logged Out Due to Inactivity',
          body: wasPersistent
            ? 'Your persistent admin session timed out after 24 hours of inactivity. Please sign in again to continue.'
            : 'For your security, standard administrator sessions automatically time out after 30 minutes of inactivity. Your session has been ended on the server.',
          policy: wasPersistent
            ? '24-Hour Inactivity Timeout'
            : '30-Minute Inactivity Timeout',
          isClockIcon: true,
        };
      case 'absolute_expired':
        return {
          title: 'Maximum Session Duration Reached',
          body: wasPersistent
            ? 'Your persistent admin session reached its 7-day maximum lifetime. Please sign in again to start a fresh session.'
            : 'Your standard admin session reached its 8-hour maximum lifetime. Please sign in again to continue.',
          policy: wasPersistent ? '7-Day Maximum Session' : '8-Hour Maximum Session',
          isClockIcon: true,
        };
      case 'revoked_other_device':
        return {
          title: 'Session Ended from Another Device',
          body: 'Your administrator password was updated or all other device sessions were signed out. Please sign in again to continue.',
          policy: 'Multi-Device Revocation',
          isClockIcon: false,
        };
      case 'account_disabled':
        return {
          title: 'Administrator Account Deactivated',
          body: 'This administrator account is currently deactivated. Please contact the Super Admin for assistance.',
          policy: 'Account Access Control',
          isClockIcon: false,
        };
      default:
        return {
          title: 'Your Admin Session Has Expired',
          body: 'Your administrator session is no longer valid on the server. Please sign in again to continue.',
          policy: wasPersistent
            ? 'Persistent Session (24h Idle / 7d Max)'
            : 'Standard Session (30m Idle / 8h Max)',
          isClockIcon: false,
        };
    }
  };

  const copy = getCopy();

  const handleSignInAgain = () => {
    dismissAdminSessionExpired();
    setActiveView('admin');
    if (typeof window !== 'undefined' && window.location.pathname !== '/admin') {
      window.history.pushState({ path: '/admin' }, '', '/admin');
    }
  };

  const handleReturnToStorefront = () => {
    dismissAdminSessionExpired();
    setActiveView('home');
    if (typeof window !== 'undefined' && window.location.pathname.startsWith('/admin')) {
      window.history.replaceState({ path: '/' }, '', '/');
    }
  };

  return (
    <div
      className="fixed inset-0 z-[100] bg-zinc-950/55 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
      role="dialog"
      aria-modal="true"
      aria-labelledby="admin-session-expired-title"
    >
      <div className="w-full max-w-[420px] bg-white rounded-2xl border border-zinc-200/90 shadow-2xl overflow-hidden animate-in zoom-in-95 duration-150">
        {/* Clean Minimal Brand Header */}
        <div className="px-6 pt-6 pb-4 bg-white border-b border-zinc-100 flex items-center justify-between">
          <div>
            <span className="font-display text-base font-extrabold tracking-[0.18em] uppercase select-none block">
              <span className="text-[#D91E2A]">RED</span>
              <span className="text-zinc-900">MODE</span>
            </span>
            <span className="text-[11px] font-medium text-zinc-500">
              Enterprise Admin Security
            </span>
          </div>
          <div className="w-10 h-10 rounded-xl bg-rose-50 border border-rose-200/80 text-[#D91E2A] flex items-center justify-center shrink-0">
            {copy.isClockIcon ? (
              <Clock className="w-5 h-5" />
            ) : (
              <ShieldAlert className="w-5 h-5" />
            )}
          </div>
        </div>

        {/* Body */}
        <div className="p-6 space-y-4">
          <div className="space-y-1.5">
            <h2
              id="admin-session-expired-title"
              className="text-lg font-bold text-zinc-900 tracking-tight"
            >
              {copy.title}
            </h2>
            <p className="text-xs text-zinc-600 leading-relaxed">{copy.body}</p>
          </div>

          <div className="p-3 rounded-xl bg-zinc-50 border border-zinc-200/80 text-[11px] text-zinc-600 flex items-center justify-between gap-2">
            <span className="font-medium text-zinc-500">Security Policy</span>
            <span className="font-semibold text-zinc-900 text-right">{copy.policy}</span>
          </div>

          <div className="space-y-2 pt-1">
            <button
              type="button"
              id="session-expired-signin-btn"
              onClick={handleSignInAgain}
              className="w-full py-3 px-4 bg-[#D91E2A] hover:bg-[#B91822] active:scale-[0.99] text-white text-xs sm:text-sm font-semibold rounded-xl shadow-xs transition-all flex items-center justify-center gap-2 cursor-pointer"
            >
              <span>Sign In Again</span>
              <ArrowRight className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={handleReturnToStorefront}
              className="w-full py-2.5 px-4 bg-white hover:bg-zinc-50 border border-zinc-200 text-zinc-600 hover:text-zinc-900 text-xs font-semibold rounded-xl transition-all flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Back to Storefront</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
