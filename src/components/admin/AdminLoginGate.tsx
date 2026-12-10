import React, { useState, useEffect } from 'react';
import {
  Lock,
  User,
  Eye,
  EyeOff,
  ArrowLeft,
  AlertCircle,
  ShieldCheck,
  KeyRound,
  CheckCircle2,
} from 'lucide-react';
import { useStore } from '../../context/StoreContext';
import { auth, googleProvider, signInWithPopup } from '../../firebase';
import {
  readKeepSignedInPreference,
  writeKeepSignedInPreference,
} from '../../utils/authSession';

type AdminGateMode = 'login' | 'reset' | 'setup';

export const AdminLoginGate: React.FC = () => {
  const {
    adminLogin,
    adminGoogleLogin,
    adminResetPasswordWithGoogle,
    setupInitialAdminPassword,
    adminSavedCredentials,
    setRememberedAdminUsername,
    setActiveView,
  } = useStore();

  // Default is ALWAYS normal Admin Login — public visitors NEVER get auto-routed to open password setup
  const [mode, setMode] = useState<AdminGateMode>('login');

  const [username, setUsername] = useState(adminSavedCredentials.username || '');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [setupToken, setSetupToken] = useState('');
  const [saveDevice, setSaveDevice] = useState(adminSavedCredentials.saved || false);
  const [trustDevice, setTrustDevice] = useState<boolean>(() => readKeepSignedInPreference());
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [successNotice, setSuccessNotice] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [isGoogleLoading, setIsGoogleLoading] = useState(false);

  const [setupTokenRequired, setSetupTokenRequired] = useState(true);
  const [claimAvailable, setClaimAvailable] = useState(false);
  const [envManaged, setEnvManaged] = useState(false);

  // Separate OTP-verified or Google-verified Super Admin Password Reset state
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetChallengeId, setResetChallengeId] = useState('');
  const [resetMaskedDest, setResetMaskedDest] = useState('');
  const [resetOtp, setResetOtp] = useState('');
  const [resetGoogleToken, setResetGoogleToken] = useState('');
  const [resetGoogleEmail, setResetGoogleEmail] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');

  // Keep remembered username reliably populated when device preference loads or updates across tabs
  useEffect(() => {
    if (adminSavedCredentials.saved) {
      setSaveDevice(true);
      if (adminSavedCredentials.username) {
        setUsername((prev) => (prev.trim() ? prev : adminSavedCredentials.username));
      }
    } else {
      setSaveDevice(false);
    }
  }, [adminSavedCredentials.saved, adminSavedCredentials.username]);

  // Check URL ?setupToken= parameter and server auth-status to render first-run setup when unclaimed
  useEffect(() => {
    let hasUrlToken = false;
    try {
      const params = new URLSearchParams(window.location.search);
      const tokenFromUrl = (params.get('setupToken') || '').trim();
      if (tokenFromUrl.length >= 16) {
        hasUrlToken = true;
        setSetupToken(tokenFromUrl);
        setMode('setup');
        // Strip sensitive one-time setup token from browser address bar immediately
        params.delete('setupToken');
        const nextQuery = params.toString();
        const cleanUrl = `${window.location.pathname}${nextQuery ? `?${nextQuery}` : ''}${window.location.hash}`;
        window.history.replaceState({}, '', cleanUrl);
      }
    } catch {
      // Ignore history/URL parsing errors in restricted contexts
    }

    let cancelled = false;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 8000) : null;
    fetch('/api/admin/auth-status', {
      method: 'GET',
      credentials: 'include',
      signal: controller?.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data?.success) return;
        const tokenReq = Boolean(data.setupTokenRequired);
        const canClaim = Boolean(data.claimAvailable);
        setSetupTokenRequired(tokenReq);
        setClaimAvailable(canClaim);
        setEnvManaged(Boolean(data.envManaged));
        if (!hasUrlToken && data.configured === false && canClaim) {
          setMode('setup');
        }
      })
      .catch(() => {})
      .finally(() => {
        if (timeoutId) clearTimeout(timeoutId);
      });

    return () => {
      cancelled = true;
      if (timeoutId) clearTimeout(timeoutId);
      controller?.abort();
    };
  }, []);

  const switchMode = (nextMode: AdminGateMode) => {
    setMode(nextMode);
    setError('');
    setSuccessNotice('');
    setPassword('');
    setConfirmPassword('');
    if (nextMode !== 'reset') {
      setResetChallengeId('');
      setResetOtp('');
      setResetGoogleToken('');
      setResetGoogleEmail('');
      setResetNewPassword('');
      setResetConfirmPassword('');
    }
  };

  const handleToggleRememberUsername = (checked: boolean) => {
    setSaveDevice(checked);
    if (!checked) {
      setRememberedAdminUsername('', false);
    } else {
      setRememberedAdminUsername(username.trim(), true);
    }
  };

  const handleToggleKeepSignedIn = (checked: boolean) => {
    setTrustDevice(checked);
    writeKeepSignedInPreference(checked);
  };

  const handleGoogleSignIn = async () => {
    if (isLoading || isGoogleLoading) return;
    setError('');
    setSuccessNotice('');
    setIsGoogleLoading(true);
    try {
      googleProvider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, googleProvider);
      const idToken = await cred.user.getIdToken(true);
      const res = await adminGoogleLogin(
        cred.user.email || undefined,
        idToken,
        trustDevice,
        saveDevice
      );
      if (!res.success) {
        setError(res.message || 'Google Sign-In could not be verified for admin access.');
      }
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        setError('Google sign-in popup was closed. Please try again.');
      } else if (code === 'auth/popup-blocked') {
        setError('Popup was blocked by browser settings. Please allow popups for this site or sign in with password.');
      } else if (code === 'auth/unauthorized-domain') {
        setError('This domain is not authorized in Firebase Auth settings yet. Please add it in Firebase Console or use password login.');
      } else {
        setError(err?.message || 'Unable to complete Google Sign-In. Please try again.');
      }
    } finally {
      setIsGoogleLoading(false);
    }
  };

  const handleGoogleVerifyForReset = async () => {
    if (isLoading || isGoogleLoading) return;
    setError('');
    setSuccessNotice('');
    setIsGoogleLoading(true);
    try {
      googleProvider.setCustomParameters({ prompt: 'select_account' });
      const cred = await signInWithPopup(auth, googleProvider);
      const idToken = await cred.user.getIdToken(true);
      if (envManaged) {
        // On envManaged servers, directly sign into admin dashboard using Google
        const res = await adminGoogleLogin(
          cred.user.email || undefined,
          idToken,
          trustDevice,
          saveDevice
        );
        if (!res.success) {
          setError(res.message || 'Google account not authorized.');
        }
        return;
      }
      setResetGoogleToken(idToken);
      setResetGoogleEmail(cred.user.email || 'Authorized Google Account');
      setResetChallengeId('');
      setSuccessNotice('Google account verified! Enter your new Super Admin password below.');
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        setError('Google popup was closed before completing verification.');
      } else {
        setError(err?.message || 'Unable to verify with Google right now.');
      }
    } finally {
      setIsGoogleLoading(false);
    }
  };

  const handleConfirmGoogleReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;
    const trimmedNew = resetNewPassword.trim();
    const trimmedConfirm = resetConfirmPassword.trim();
    if (trimmedNew.length < 8) {
      setError('New password must be at least 8 characters long.');
      return;
    }
    if (trimmedNew !== trimmedConfirm) {
      setError('New passwords do not match.');
      return;
    }
    setError('');
    setSuccessNotice('');
    setIsLoading(true);
    try {
      const result = await adminResetPasswordWithGoogle(
        resetGoogleToken,
        trimmedNew,
        trimmedConfirm
      );
      if (!result.success) {
        setError(result.message || 'Unable to update password.');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleTokenSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;

    const trimmedToken = setupToken.trim();
    const trimmedPass = password.trim();
    const trimmedConfirm = confirmPassword.trim();

    if (setupTokenRequired && trimmedToken.length < 16) {
      setError('A valid one-time administrator setup token is required.');
      return;
    }
    if (trimmedPass.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (trimmedPass !== trimmedConfirm) {
      setError('Passwords do not match.');
      return;
    }

    setError('');
    setSuccessNotice('');
    setIsLoading(true);
    try {
      const result = await setupInitialAdminPassword(trimmedToken, trimmedPass, trimmedConfirm, trustDevice);
      if (!result.success) {
        setError(result.message || 'Unable to authorize initial admin setup.');
      }
    } catch (err: any) {
      setError(err?.message || 'Setup failed. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleRequestResetOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;

    const cleanId = resetIdentifier.trim();
    if (!cleanId) {
      setError('Please enter your Super Admin username or registered email.');
      return;
    }

    setError('');
    setSuccessNotice('');
    setIsLoading(true);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 12000) : null;
    try {
      const res = await fetch('/api/admin/password-reset/request-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
        signal: controller?.signal,
        body: JSON.stringify({ identifier: cleanId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success || !data?.challengeId) {
        setError(data?.message || 'Unable to send recovery verification code.');
        return;
      }
      setResetChallengeId(String(data.challengeId));
      setResetMaskedDest(String(data.maskedDestination || 'registered Super Admin mobile'));
      setSuccessNotice(data.message || 'Verification OTP sent to the registered Super Admin mobile.');
    } catch (err: any) {
      setError(
        err?.name === 'AbortError'
          ? 'Request timed out. Use Verify with Google above for instant access.'
          : 'Unable to reach authentication server. Please try again.'
      );
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      setIsLoading(false);
    }
  };

  const handleConfirmPasswordReset = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;

    const cleanOtp = resetOtp.replace(/\D/g, '');
    const trimmedNew = resetNewPassword.trim();
    const trimmedConfirm = resetConfirmPassword.trim();

    if (cleanOtp.length !== 6) {
      setError('Please enter the 6-digit verification OTP.');
      return;
    }
    if (trimmedNew.length < 8) {
      setError('New password must be at least 8 characters long.');
      return;
    }
    if (trimmedNew !== trimmedConfirm) {
      setError('New passwords do not match.');
      return;
    }

    setError('');
    setSuccessNotice('');
    setIsLoading(true);
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 12000) : null;
    try {
      const res = await fetch('/api/admin/password-reset/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
        signal: controller?.signal,
        body: JSON.stringify({
          challengeId: resetChallengeId,
          otp: cleanOtp,
          newPassword: trimmedNew,
          confirmPassword: trimmedConfirm,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        setError(data?.message || 'Unable to reset password. Please check your OTP and try again.');
        return;
      }
      setMode('login');
      setResetChallengeId('');
      setResetOtp('');
      setResetNewPassword('');
      setResetConfirmPassword('');
      setPassword('');
      setSuccessNotice(
        data.message || 'Super Admin password updated securely. Please sign in with your new password.'
      );
    } catch (err: any) {
      setError(
        err?.name === 'AbortError'
          ? 'Server timed out. Please try again.'
          : 'Unable to reach authentication server. Please try again.'
      );
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      setIsLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading || isGoogleLoading) return;

    const trimmedUsername = username.trim();
    const trimmedPassword = password.trim();

    if (!trimmedUsername || !trimmedPassword) {
      setError('Please enter both your admin username and password.');
      return;
    }

    setError('');
    setSuccessNotice('');
    setIsLoading(true);

    try {
      const result = await Promise.resolve(
        adminLogin(trimmedUsername, trimmedPassword, saveDevice, trustDevice)
      );
      if (!result.success) {
        setError(result.message || 'Invalid username or password.');
      }
    } catch (err: any) {
      setError(err?.message || 'Authentication failed. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F8F9FA] flex flex-col justify-center items-center p-4 overflow-x-hidden">
      <div className="w-full max-w-[440px] bg-white rounded-2xl border border-zinc-200/90 shadow-xl shadow-zinc-900/5 overflow-hidden">
        {/* Clean Minimal Header */}
        <div className="px-6 pt-6 pb-4 bg-white border-b border-zinc-100">
          <div className="mb-2.5">
            <span className="font-display text-lg font-extrabold tracking-[0.18em] uppercase select-none">
              <span className="text-[#D91E2A]">RED</span>
              <span className="text-zinc-900">MODE</span>
            </span>
          </div>
          <h1 className="text-xl font-semibold text-zinc-900 tracking-tight">
            {mode === 'setup'
              ? setupTokenRequired
                ? 'Authorized First-Time Setup'
                : 'First-Time Super Admin Setup'
              : mode === 'reset'
              ? 'Reset Password / Quick Access'
              : 'Enterprise Admin Portal'}
          </h1>
          {mode === 'setup' && (
            <p className="text-xs text-zinc-500 mt-1">
              {setupTokenRequired
                ? 'Requires a valid one-time server setup token. Setup locks permanently once initialized.'
                : 'No admin password is configured yet on this preview server. Create your Super Admin password to claim access.'}
            </p>
          )}
          {mode === 'reset' && (
            <p className="text-xs text-zinc-500 mt-1">
              Verify instantly with your registered Google account or use a 6-digit recovery OTP.
            </p>
          )}
        </div>

        {mode === 'setup' ? (
          <form onSubmit={handleTokenSetupSubmit} className="p-6 space-y-4">
            {error && (
              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-medium flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="p-3 bg-zinc-50 border border-zinc-200 rounded-xl text-xs text-zinc-700 flex items-start gap-2.5">
              <ShieldCheck className="w-4 h-4 text-zinc-700 shrink-0 mt-0.5" />
              <span>
                {setupTokenRequired
                  ? 'First-time setup is restricted to the authorized Super Admin account using a single-use server setup token.'
                  : 'Your new password will be hashed on the server for Super Admin (username: admin), and first-time setup will lock automatically once saved.'}
              </span>
            </div>

            {setupTokenRequired && (
              <div>
                <label
                  htmlFor="setup-admin-token"
                  className="block text-xs font-medium text-zinc-800 mb-1.5"
                >
                  One-Time Setup Token
                </label>
                <div className="relative">
                  <KeyRound className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="setup-admin-token"
                    type="password"
                    value={setupToken}
                    onChange={(e) => {
                      setSetupToken(e.target.value);
                      if (error) setError('');
                    }}
                    required
                    autoComplete="off"
                    placeholder="Paste server-issued setup token"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                    autoFocus={!setupToken}
                  />
                </div>
              </div>
            )}

            <div>
              <label
                htmlFor="setup-admin-password"
                className="block text-xs font-medium text-zinc-800 mb-1.5"
              >
                New Super Admin Password (min 8 characters)
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="setup-admin-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError('');
                  }}
                  required
                  minLength={8}
                  autoComplete="new-password"
                  placeholder="Choose a strong password"
                  className="w-full pl-10 pr-10 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                  autoFocus={!setupTokenRequired || Boolean(setupToken)}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-700 transition-colors cursor-pointer"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div>
              <label
                htmlFor="setup-admin-confirm"
                className="block text-xs font-medium text-zinc-800 mb-1.5"
              >
                Confirm Password
              </label>
              <div className="relative">
                <Lock className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="setup-admin-confirm"
                  type={showPassword ? 'text' : 'password'}
                  value={confirmPassword}
                  onChange={(e) => {
                    setConfirmPassword(e.target.value);
                    if (error) setError('');
                  }}
                  required
                  minLength={8}
                  autoComplete="new-password"
                  placeholder="Re-enter your password"
                  className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={isLoading}
              className="w-full py-3 px-4 mt-1 bg-[#D91E2A] hover:bg-[#B91822] active:scale-[0.99] disabled:opacity-60 text-white text-sm font-semibold rounded-xl shadow-xs transition-all flex items-center justify-center cursor-pointer"
            >
              <span>
                {isLoading
                  ? 'Saving & Signing In...'
                  : setupTokenRequired
                  ? 'Complete Authorized Setup \u2192'
                  : 'Set Password & Sign In \u2192'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => switchMode('login')}
              className="w-full py-2 text-xs font-medium text-zinc-600 hover:text-zinc-900 transition-colors cursor-pointer"
            >
              Back to Admin Sign In
            </button>
          </form>
        ) : mode === 'reset' ? (
          resetGoogleToken ? (
            <form onSubmit={handleConfirmGoogleReset} className="p-6 space-y-4">
              {error && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-medium flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              {successNotice && (
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-xs font-medium flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{successNotice}</span>
                </div>
              )}

              <div className="p-3 bg-zinc-50 border border-zinc-200 rounded-xl text-xs text-zinc-700">
                Verified Google Account: <strong className="text-zinc-900">{resetGoogleEmail}</strong>
              </div>

              <div>
                <label htmlFor="google-reset-new-password" className="block text-xs font-medium text-zinc-800 mb-1.5">
                  New Super Admin Password (min 8 characters)
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="google-reset-new-password"
                    type={showPassword ? 'text' : 'password'}
                    value={resetNewPassword}
                    onChange={(e) => {
                      setResetNewPassword(e.target.value);
                      if (error) setError('');
                    }}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    placeholder="Enter new password"
                    className="w-full pl-10 pr-10 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                    autoFocus
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-700 transition-colors cursor-pointer"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label htmlFor="google-reset-confirm-password" className="block text-xs font-medium text-zinc-800 mb-1.5">
                  Confirm New Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="google-reset-confirm-password"
                    type={showPassword ? 'text' : 'password'}
                    value={resetConfirmPassword}
                    onChange={(e) => {
                      setResetConfirmPassword(e.target.value);
                      if (error) setError('');
                    }}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    placeholder="Re-enter new password"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={isLoading}
                className="w-full py-3 px-4 bg-[#D91E2A] hover:bg-[#B91822] active:scale-[0.99] disabled:opacity-60 text-white text-sm font-semibold rounded-xl shadow-xs transition-all flex items-center justify-center cursor-pointer"
              >
                <span>{isLoading ? 'Saving Password...' : 'Save Password & Sign In \u2192'}</span>
              </button>

              <button
                type="button"
                onClick={() => switchMode('login')}
                className="w-full py-2 text-xs font-medium text-zinc-600 hover:text-zinc-900 transition-colors cursor-pointer"
              >
                Back to Admin Sign In
              </button>
            </form>
          ) : resetChallengeId ? (
            <form onSubmit={handleConfirmPasswordReset} className="p-6 space-y-4">
              {error && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-medium flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              {successNotice && (
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-xs font-medium flex items-start gap-2">
                  <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{successNotice}</span>
                </div>
              )}

              <div>
                <label htmlFor="reset-otp-code" className="block text-xs font-medium text-zinc-800 mb-1.5">
                  6-Digit Verification OTP ({resetMaskedDest})
                </label>
                <input
                  id="reset-otp-code"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={resetOtp}
                  onChange={(e) => {
                    setResetOtp(e.target.value.replace(/\D/g, '').slice(0, 6));
                    if (error) setError('');
                  }}
                  required
                  placeholder="Enter 6-digit OTP"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-zinc-200 text-sm tracking-[0.25em] font-mono text-zinc-900 placeholder:tracking-normal placeholder:font-sans placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                  autoFocus
                />
              </div>

              <div>
                <label htmlFor="reset-new-password" className="block text-xs font-medium text-zinc-800 mb-1.5">
                  New Super Admin Password (min 8 characters)
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="reset-new-password"
                    type={showPassword ? 'text' : 'password'}
                    value={resetNewPassword}
                    onChange={(e) => {
                      setResetNewPassword(e.target.value);
                      if (error) setError('');
                    }}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    placeholder="Enter a strong new password"
                    className="w-full pl-10 pr-10 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-700 transition-colors cursor-pointer"
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label htmlFor="reset-confirm-password" className="block text-xs font-medium text-zinc-800 mb-1.5">
                  Confirm New Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="reset-confirm-password"
                    type={showPassword ? 'text' : 'password'}
                    value={resetConfirmPassword}
                    onChange={(e) => {
                      setResetConfirmPassword(e.target.value);
                      if (error) setError('');
                    }}
                    required
                    minLength={8}
                    autoComplete="new-password"
                    placeholder="Re-enter your new password"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={isLoading}
                className="w-full py-3 px-4 bg-[#D91E2A] hover:bg-[#B91822] active:scale-[0.99] disabled:opacity-60 text-white text-sm font-semibold rounded-xl shadow-xs transition-all flex items-center justify-center cursor-pointer"
              >
                <span>{isLoading ? 'Verifying OTP & Updating...' : 'Verify OTP & Reset Password'}</span>
              </button>

              <button
                type="button"
                onClick={() => switchMode('login')}
                className="w-full py-2 text-xs font-medium text-zinc-600 hover:text-zinc-900 transition-colors cursor-pointer"
              >
                Cancel & Return to Sign In
              </button>
            </form>
          ) : (
            <form onSubmit={handleRequestResetOtp} className="p-6 space-y-4">
              {error && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-medium flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="button"
                onClick={handleGoogleVerifyForReset}
                disabled={isGoogleLoading || isLoading}
                className="w-full py-2.5 px-4 bg-zinc-900 hover:bg-black disabled:opacity-60 text-white text-xs font-semibold rounded-xl transition-all flex items-center justify-center gap-2.5 cursor-pointer"
              >
                <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    fill="#EA4335"
                    d="M12 5c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 1.79 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.91 6.16-4.91z"
                  />
                  <path
                    fill="#4285F4"
                    d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58l3.7 2.87c2.16-1.99 3.72-4.92 3.72-8.69z"
                  />
                  <path
                    fill="#FBBC05"
                    d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"
                  />
                  <path
                    fill="#34A853"
                    d="M12 23c3.24 0 5.95-1.08 7.93-2.91l-3.7-2.87c-1.08.72-2.45 1.16-4.23 1.16-2.86 0-5.29-2.31-6.16-4.91H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                  />
                </svg>
                <span>
                  {isGoogleLoading
                    ? 'Verifying Google Account...'
                    : envManaged
                    ? 'Sign In Instantly with Google'
                    : 'Verify with Google & Set New Password'}
                </span>
              </button>

              <div className="relative flex items-center py-1">
                <div className="flex-grow border-t border-zinc-200" />
                <span className="shrink mx-3 text-[11px] font-medium text-zinc-400 uppercase tracking-wider">
                  or reset via mobile OTP
                </span>
                <div className="flex-grow border-t border-zinc-200" />
              </div>

              <div>
                <label htmlFor="reset-admin-identifier" className="block text-xs font-medium text-zinc-800 mb-1.5">
                  Super Admin Username or Registered Email
                </label>
                <div className="relative">
                  <User className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="reset-admin-identifier"
                    type="text"
                    value={resetIdentifier}
                    onChange={(e) => {
                      setResetIdentifier(e.target.value);
                      if (error) setError('');
                    }}
                    required
                    placeholder="Enter Super Admin username or email"
                    className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                    autoFocus
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={isLoading || isGoogleLoading}
                className="w-full py-3 px-4 bg-[#D91E2A] hover:bg-[#B91822] active:scale-[0.99] disabled:opacity-60 text-white text-sm font-semibold rounded-xl shadow-xs transition-all flex items-center justify-center cursor-pointer"
              >
                <span>{isLoading ? 'Sending Verification OTP...' : 'Send Recovery OTP to Registered Mobile'}</span>
              </button>

              <button
                type="button"
                onClick={() => switchMode('login')}
                className="w-full py-2 text-xs font-medium text-zinc-600 hover:text-zinc-900 transition-colors cursor-pointer"
              >
                Back to Admin Sign In
              </button>
            </form>
          )
        ) : (
          /* Standard Admin Username & Password Login Form + 1-Click Google Sign-In */
          <form onSubmit={handleSubmit} className="p-6 space-y-4">
            {error && (
              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-medium flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}
            {successNotice && (
              <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-emerald-800 text-xs font-medium flex items-start gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                <span>{successNotice}</span>
              </div>
            )}

            <button
              type="button"
              onClick={handleGoogleSignIn}
              disabled={isLoading || isGoogleLoading}
              className="w-full py-2.5 px-4 bg-white hover:bg-zinc-50 active:scale-[0.99] disabled:opacity-60 border border-zinc-200 text-zinc-800 text-sm font-medium rounded-xl shadow-2xs transition-all flex items-center justify-center gap-2.5 cursor-pointer"
            >
              <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  fill="#EA4335"
                  d="M12 5c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 1.79 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.91 6.16-4.91z"
                />
                <path
                  fill="#4285F4"
                  d="M23.49 12.27c0-.79-.07-1.54-.19-2.27H12v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58l3.7 2.87c2.16-1.99 3.72-4.92 3.72-8.69z"
                />
                <path
                  fill="#FBBC05"
                  d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l3.66-2.84z"
                />
                <path
                  fill="#34A853"
                  d="M12 23c3.24 0 5.95-1.08 7.93-2.91l-3.7-2.87c-1.08.72-2.45 1.16-4.23 1.16-2.86 0-5.29-2.31-6.16-4.91H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                />
              </svg>
              <span>
                {isGoogleLoading ? 'Signing in with Google...' : 'Continue with Google'}
              </span>
            </button>

            <div className="relative flex items-center py-0.5">
              <div className="flex-grow border-t border-zinc-200" />
              <span className="shrink mx-3 text-[11px] font-medium text-zinc-400 uppercase tracking-wider">
                or sign in with password
              </span>
              <div className="flex-grow border-t border-zinc-200" />
            </div>

            <div>
              <label
                htmlFor="admin-username"
                className="block text-xs font-medium text-zinc-800 mb-1.5"
              >
                Admin Username
              </label>
              <div className="relative">
                <User className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="admin-username"
                  type="text"
                  value={username}
                  onChange={(e) => {
                    const nextVal = e.target.value;
                    setUsername(nextVal);
                    if (saveDevice) {
                      setRememberedAdminUsername(nextVal, true);
                    }
                    if (error) setError('');
                  }}
                  required
                  autoComplete="username"
                  placeholder="Enter your username"
                  className="w-full pl-10 pr-3.5 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                  autoFocus={!username}
                />
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label
                  htmlFor="admin-password"
                  className="block text-xs font-medium text-zinc-800"
                >
                  Password
                </label>
                <button
                  type="button"
                  onClick={() => {
                    setResetIdentifier(username.trim());
                    switchMode('reset');
                  }}
                  className="text-xs font-medium text-zinc-500 hover:text-[#D91E2A] transition-colors cursor-pointer"
                >
                  Forgot password?
                </button>
              </div>
              <div className="relative">
                <Lock className="w-4 h-4 text-zinc-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="admin-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError('');
                  }}
                  required
                  autoComplete="current-password"
                  placeholder="Enter your password"
                  className="w-full pl-10 pr-10 py-2.5 rounded-xl border border-zinc-200 text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:border-[#D91E2A] focus:ring-2 focus:ring-[#D91E2A]/15 transition-all bg-white"
                  autoFocus={Boolean(username)}
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-zinc-400 hover:text-zinc-700 transition-colors cursor-pointer"
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <div className="space-y-2.5 pt-0.5">
              <label className="flex items-center gap-2.5 cursor-pointer select-none">
                <input
                  id="remember-admin-username"
                  type="checkbox"
                  checked={saveDevice}
                  onChange={(e) => handleToggleRememberUsername(e.target.checked)}
                  className="w-4 h-4 accent-[#D91E2A] rounded border-zinc-300 cursor-pointer"
                />
                <span className="text-xs font-medium text-zinc-700">
                  Remember username on this device
                </span>
              </label>

              <label className="flex items-start gap-2.5 cursor-pointer select-none">
                <input
                  id="keep-admin-signed-in"
                  type="checkbox"
                  checked={trustDevice}
                  onChange={(e) => handleToggleKeepSignedIn(e.target.checked)}
                  className="w-4 h-4 mt-0.5 accent-[#D91E2A] rounded border-zinc-300 cursor-pointer"
                />
                <div>
                  <span className="block text-xs font-medium text-zinc-700">
                    Keep me signed in
                  </span>
                  <span className="block text-[11px] text-zinc-500">
                    Persistent session up to 7 days (24h inactivity). Unchecked uses 30-minute timeout.
                  </span>
                </div>
              </label>
            </div>

            <button
              type="submit"
              disabled={isLoading || isGoogleLoading}
              className="w-full py-3 px-4 mt-1 bg-[#D91E2A] hover:bg-[#B91822] active:scale-[0.99] disabled:opacity-60 text-white text-sm font-semibold rounded-xl shadow-xs transition-all flex items-center justify-center cursor-pointer"
            >
              <span>
                {isLoading ? 'Signing in...' : 'Sign In to Admin Dashboard \u2192'}
              </span>
            </button>

            {claimAvailable && !setupTokenRequired && (
              <button
                type="button"
                onClick={() => switchMode('setup')}
                className="w-full py-1.5 text-xs font-medium text-[#D91E2A] hover:underline transition-colors cursor-pointer"
              >
                First-time setup: Create Super Admin password
              </button>
            )}
          </form>
        )}

        {/* Minimal Footer */}
        <div className="px-6 py-3.5 bg-zinc-50/70 border-t border-zinc-100 flex items-center">
          <button
            type="button"
            onClick={() => setActiveView('home')}
            className="text-xs font-medium text-zinc-500 hover:text-zinc-900 flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            <span>Back to Storefront</span>
          </button>
        </div>
      </div>
    </div>
  );
};
