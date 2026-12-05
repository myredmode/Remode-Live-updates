import React, { useState, useEffect } from 'react';
import { Lock, User, Eye, EyeOff, ArrowLeft, AlertCircle, ShieldCheck } from 'lucide-react';
import { useStore } from '../../context/StoreContext';

export const AdminLoginGate: React.FC = () => {
  const {
    adminLogin,
    setupInitialAdminPassword,
    adminSavedCredentials,
    setRememberedAdminUsername,
    setActiveView,
  } = useStore();

  const [needsInitialSetup, setNeedsInitialSetup] = useState(false);
  const [checkingStatus, setCheckingStatus] = useState(true);

  const [username, setUsername] = useState(adminSavedCredentials.username || '');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [saveDevice, setSaveDevice] = useState(adminSavedCredentials.saved || false);
  const [trustDevice, setTrustDevice] = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  // Keep remembered username reliably populated when device preference loads or updates across tabs
  useEffect(() => {
    if (adminSavedCredentials.saved && adminSavedCredentials.username) {
      setUsername((prev) => (prev.trim() ? prev : adminSavedCredentials.username));
      setSaveDevice(true);
    } else if (!adminSavedCredentials.saved) {
      setSaveDevice(false);
    }
  }, [adminSavedCredentials.saved, adminSavedCredentials.username]);

  useEffect(() => {
    let active = true;
    fetch('/api/admin/auth-status', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (active && data?.needsInitialSetup) {
          setNeedsInitialSetup(true);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (active) setCheckingStatus(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const handleToggleRememberUsername = (checked: boolean) => {
    setSaveDevice(checked);
    // Immediately clear saved username from this device when unchecked
    if (!checked) {
      setRememberedAdminUsername('', false);
    } else if (username.trim()) {
      setRememberedAdminUsername(username.trim(), true);
    }
  };

  const handleInitialSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;

    const trimmedPass = password.trim();
    const trimmedConfirm = confirmPassword.trim();
    if (trimmedPass.length < 8) {
      setError('Password must be at least 8 characters long.');
      return;
    }
    if (trimmedPass !== trimmedConfirm) {
      setError('Passwords do not match.');
      return;
    }

    setError('');
    setIsLoading(true);
    try {
      const result = await setupInitialAdminPassword(trimmedPass, trimmedConfirm, trustDevice);
      if (!result.success) {
        setError(result.message || 'Unable to save initial admin password.');
      }
    } catch (err: any) {
      setError(err?.message || 'Setup failed. Please try again.');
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
    setIsLoading(true);

    try {
      const result = await Promise.resolve(
        adminLogin(trimmedUsername, trimmedPassword, saveDevice, trustDevice)
      );
      if (!result.success) {
        if (result.needsInitialSetup) {
          setNeedsInitialSetup(true);
          setPassword('');
          setConfirmPassword('');
          setError('');
        } else {
          setError(result.message || 'Invalid username or password.');
        }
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
            {needsInitialSetup ? 'Set Initial Super Admin Password' : 'Enterprise Admin Portal'}
          </h1>
          {needsInitialSetup && (
            <p className="text-xs text-zinc-500 mt-1">
              Create your private Super Admin password to lock this portal. This one-time setup disables automatically once saved.
            </p>
          )}
        </div>

        {checkingStatus ? (
          <div className="p-8 text-center text-xs text-zinc-500">Checking admin security status...</div>
        ) : needsInitialSetup ? (
          <form onSubmit={handleInitialSetupSubmit} className="p-6 space-y-4">
            {error && (
              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-medium flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
              </div>
            )}

            <div className="p-3 bg-zinc-50 border border-zinc-200 rounded-xl text-xs text-zinc-700 flex items-start gap-2.5">
              <ShieldCheck className="w-4 h-4 text-zinc-700 shrink-0 mt-0.5" />
              <span>
                Account: <strong className="text-zinc-900">admin</strong> (myredmode@gmail.com). Your password is stored exclusively as a salted server-side cryptographic hash.
              </span>
            </div>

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

            <label className="flex items-start gap-2.5 cursor-pointer select-none pt-0.5">
              <input
                type="checkbox"
                checked={trustDevice}
                onChange={(e) => setTrustDevice(e.target.checked)}
                className="w-4 h-4 mt-0.5 accent-[#D91E2A] rounded border-zinc-300 cursor-pointer"
              />
              <div>
                <span className="block text-xs font-medium text-zinc-700">
                  Keep me signed in on this device
                </span>
                <span className="block text-[11px] text-zinc-500">
                  Stays signed in up to 7 days (24h inactivity timeout). Uncheck for 30-minute session.
                </span>
              </div>
            </label>

            <button
              type="submit"
              disabled={isLoading}
              className="w-full py-3 px-4 mt-1 bg-[#D91E2A] hover:bg-[#B91822] active:scale-[0.99] disabled:opacity-60 text-white text-sm font-semibold rounded-xl shadow-xs transition-all flex items-center justify-center cursor-pointer"
            >
              <span>{isLoading ? 'Securing Admin Portal...' : 'Save Password & Enter Dashboard \u2192'}</span>
            </button>
          </form>
        ) : (
          /* Username & Password Login Form */
          <form onSubmit={handleSubmit} className="p-6 space-y-4">
            {error && (
              <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-700 text-xs font-medium flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{error}</span>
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
              <label
                htmlFor="admin-password"
                className="block text-xs font-medium text-zinc-800 mb-1.5"
              >
                Password
              </label>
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
