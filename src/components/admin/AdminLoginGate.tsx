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

type AdminGateMode = 'login' | 'reset' | 'setup';

export const AdminLoginGate: React.FC = () => {
  const {
    adminLogin,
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
  const [trustDevice, setTrustDevice] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [successNotice, setSuccessNotice] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  const [setupTokenRequired, setSetupTokenRequired] = useState(true);
  const [claimAvailable, setClaimAvailable] = useState(false);

  // Separate OTP-verified Super Admin Password Reset state
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetChallengeId, setResetChallengeId] = useState('');
  const [resetMaskedDest, setResetMaskedDest] = useState('');
  const [resetOtp, setResetOtp] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetConfirmPassword, setResetConfirmPassword] = useState('');

  // Keep remembered username reliably populated when device preference loads or updates across tabs
  useEffect(() => {
    if (adminSavedCredentials.saved && adminSavedCredentials.username) {
      setUsername((prev) => (prev.trim() ? prev : adminSavedCredentials.username));
      setSaveDevice(true);
    } else if (!adminSavedCredentials.saved) {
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
    fetch('/api/admin/auth-status', { method: 'GET', credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data?.success) return;
        const tokenReq = Boolean(data.setupTokenRequired);
        const canClaim = Boolean(data.claimAvailable);
        setSetupTokenRequired(tokenReq);
        setClaimAvailable(canClaim);
        if (!hasUrlToken && data.configured === false && canClaim) {
          setMode('setup');
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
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
      setResetNewPassword('');
      setResetConfirmPassword('');
    }
  };

  const handleToggleRememberUsername = (checked: boolean) => {
    setSaveDevice(checked);
    // Immediately clear saved username from this device when unchecked
    if (!checked) {
      setRememberedAdminUsername('', false);
    } else if (username.trim()) {
      setRememberedAdminUsername(username.trim(), true);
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
    try {
      const res = await fetch('/api/admin/password-reset/request-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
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
    } catch {
      setError('Unable to reach authentication server. Please try again.');
    } finally {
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
    try {
      const res = await fetch('/api/admin/password-reset/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'RedMode-Client' },
        credentials: 'include',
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
    } catch {
      setError('Unable to reach authentication server. Please try again.');
    } finally {
      setIsLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;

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
              ? 'Super Admin Password Recovery'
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
              Verify your identity with a one-time code sent exclusively to the registered Super Admin mobile.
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
          resetChallengeId ? (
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
                disabled={isLoading}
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
          /* Standard Admin Username & Password Login Form */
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
                    setUsername(e.target.value);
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
                  onChange={(e) => setTrustDevice(e.target.checked)}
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
              disabled={isLoading}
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
