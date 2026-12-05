import React, { useState, useEffect, useMemo } from 'react';
import {
  Activity,
  Truck,
  Tag,
  Printer,
  FileCheck,
  CheckCircle2,
  Layers,
  Download,
  Calendar,
  X,
} from 'lucide-react';
import { AdminActivityLog, AdminRole } from '../../types';
import {
  getAdminActivities,
  subscribeToActivities,
  formatActivityTime,
  exportActivitiesToCSV,
} from '../../utils/activityLogger';

interface StaffActivityMonitorProps {
  mode?: 'role_dashboard' | 'super_admin' | 'compact';
  targetRole?: AdminRole;
  title?: string;
  className?: string;
}

type RoleFilterOption = 'all' | 'Label Admin' | 'Listing + Label Admin';
type DatePresetOption = 'all' | 'today' | 'yesterday' | '7days' | '30days' | 'custom';

export const StaffActivityMonitor: React.FC<StaffActivityMonitorProps> = ({
  mode = 'role_dashboard',
  targetRole,
  title,
  className = '',
}) => {
  const [allLogs, setAllLogs] = useState<AdminActivityLog[]>([]);
  const [selectedRoleFilter, setSelectedRoleFilter] = useState<RoleFilterOption>(
    targetRole === 'Label Admin'
      ? 'Label Admin'
      : targetRole === 'Listing + Label Admin'
      ? 'Listing + Label Admin'
      : 'all'
  );
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  // Expand toggles (default shows Last 5 Actions, with View All option for full real history)
  const [showAllLabelLogs, setShowAllLabelLogs] = useState(false);
  const [showAllListingLogs, setShowAllListingLogs] = useState(false);
  const [showAllSingleLogs, setShowAllSingleLogs] = useState(false);

  // Dedicated Date Range Activity Export Modal State
  const [isActivityDateModalOpen, setIsActivityDateModalOpen] = useState(false);
  const [activityDatePreset, setActivityDatePreset] = useState<DatePresetOption>('7days');
  const [activityCustomStart, setActivityCustomStart] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 7);
    return d.toISOString().slice(0, 10);
  });
  const [activityCustomEnd, setActivityCustomEnd] = useState(() =>
    new Date().toISOString().slice(0, 10)
  );
  const [activityExportRole, setActivityExportRole] = useState<RoleFilterOption>('all');

  // Lock background scroll & support ESC when date export modal is open
  useEffect(() => {
    if (!isActivityDateModalOpen) return;
    const orig = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsActivityDateModalOpen(false);
    };
    window.addEventListener('keydown', handleEsc);
    return () => {
      document.body.style.overflow = orig;
      window.removeEventListener('keydown', handleEsc);
    };
  }, [isActivityDateModalOpen]);

  // Initial load & live subscription to activity logs
  useEffect(() => {
    setAllLogs(getAdminActivities());
    const unsubscribe = subscribeToActivities((updated) => {
      setAllLogs(updated);
    });
    return unsubscribe;
  }, []);

  // Reset single-list expansion when switching filter
  useEffect(() => {
    setShowAllSingleLogs(false);
  }, [selectedRoleFilter, targetRole]);

  const showToast = (msg: string) => {
    setToastMsg(msg);
    setTimeout(() => setToastMsg((prev) => (prev === msg ? null : prev)), 4000);
  };

  const handleExportCSV = (role?: AdminRole | 'all') => {
    const res = exportActivitiesToCSV(role);
    const targetLabel =
      role === 'Label Admin'
        ? 'Label Admin'
        : role === 'Listing + Label Admin'
        ? 'Listing + Label Admin'
        : 'All Staff';
    showToast(`Exported ${res.count} activity log(s) for ${targetLabel} to CSV.`);
  };

  // Compute matching activities for the Date Export Modal
  const matchingActivitiesForExport = useMemo(() => {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const oneDayMs = 24 * 60 * 60 * 1000;

    return allLogs.filter((l) => {
      if (activityExportRole !== 'all' && l.role !== activityExportRole) {
        return false;
      }

      const t = new Date(l.timestamp).getTime();
      if (isNaN(t)) return false;

      switch (activityDatePreset) {
        case 'today':
          return t >= startOfToday;
        case 'yesterday':
          return t >= startOfToday - oneDayMs && t < startOfToday;
        case '7days':
          return t >= startOfToday - 7 * oneDayMs;
        case '30days':
          return t >= startOfToday - 30 * oneDayMs;
        case 'custom': {
          if (activityCustomStart) {
            const startT = new Date(activityCustomStart).setHours(0, 0, 0, 0);
            if (t < startT) return false;
          }
          if (activityCustomEnd) {
            const endT = new Date(activityCustomEnd).setHours(23, 59, 59, 999);
            if (t > endT) return false;
          }
          return true;
        }
        default:
          return true;
      }
    });
  }, [allLogs, activityExportRole, activityDatePreset, activityCustomStart, activityCustomEnd]);

  const handleExecuteActivityDateExport = () => {
    if (matchingActivitiesForExport.length === 0) {
      showToast('No activity logs found for the selected date range.');
      return;
    }
    const res = exportActivitiesToCSV(activityExportRole, {
      preset: activityDatePreset,
      startDate: activityCustomStart,
      endDate: activityCustomEnd,
    });
    showToast(`Exported ${res.count} activity log(s) (${activityDatePreset}) to CSV.`);
    setIsActivityDateModalOpen(false);
  };

  // Real activity slices derived from live allLogs state
  const allLabelAdminLogs = useMemo(
    () => allLogs.filter((l) => l.role === 'Label Admin'),
    [allLogs]
  );
  const allListingAdminLogs = useMemo(
    () => allLogs.filter((l) => l.role === 'Listing + Label Admin'),
    [allLogs]
  );

  const visibleLabelLogs = showAllLabelLogs ? allLabelAdminLogs : allLabelAdminLogs.slice(0, 5);
  const visibleListingLogs = showAllListingLogs
    ? allListingAdminLogs
    : allListingAdminLogs.slice(0, 5);

  const allSingleRoleLogs = useMemo(() => {
    if (mode === 'role_dashboard' && targetRole) {
      return allLogs.filter((l) => l.role === targetRole);
    }
    if (selectedRoleFilter === 'all') {
      return allLogs.filter(
        (l) => l.role === 'Label Admin' || l.role === 'Listing + Label Admin'
      );
    }
    return allLogs.filter((l) => l.role === selectedRoleFilter);
  }, [allLogs, mode, targetRole, selectedRoleFilter]);

  const visibleSingleRoleLogs = showAllSingleLogs
    ? allSingleRoleLogs
    : allSingleRoleLogs.slice(0, 5);

  const getActionIcon = (type: AdminActivityLog['type']) => {
    switch (type) {
      case 'awb_generation':
        return <Truck className="w-3.5 h-3.5 text-zinc-500" />;
      case 'label_print':
        return <Printer className="w-3.5 h-3.5 text-zinc-500" />;
      case 'manifest_download':
        return <FileCheck className="w-3.5 h-3.5 text-zinc-500" />;
      case 'order_status':
        return <CheckCircle2 className="w-3.5 h-3.5 text-zinc-500" />;
      case 'product_create':
      case 'product_update':
        return <Tag className="w-3.5 h-3.5 text-zinc-500" />;
      case 'inventory_update':
        return <Layers className="w-3.5 h-3.5 text-zinc-500" />;
      default:
        return <Activity className="w-3.5 h-3.5 text-zinc-500" />;
    }
  };

  const getActionCategoryLabel = (type: AdminActivityLog['type']) => {
    switch (type) {
      case 'awb_generation':
        return 'AWB';
      case 'label_print':
        return 'Label';
      case 'manifest_download':
        return 'Manifest';
      case 'order_status':
        return 'Status';
      case 'product_create':
        return 'Catalog';
      case 'product_update':
        return 'Listing';
      case 'inventory_update':
        return 'Stock';
      default:
        return 'Action';
    }
  };

  const formatExactDateTime = (iso: string) => {
    try {
      return new Date(iso).toLocaleString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return iso;
    }
  };

  const renderActivityRow = (log: AdminActivityLog, showRole = false) => {
    const category = getActionCategoryLabel(log.type);
    const roleDotClass =
      log.role === 'Label Admin'
        ? 'bg-emerald-600'
        : log.role === 'Listing + Label Admin'
        ? 'bg-blue-600'
        : 'bg-zinc-400';

    return (
      <div
        key={log.id}
        className="py-2.5 flex items-start justify-between gap-3 hover:bg-zinc-50/70 transition-colors"
      >
        <div className="flex items-start gap-2.5 min-w-0 flex-1">
          <div className="w-7 h-7 rounded-md bg-white border border-zinc-200 flex items-center justify-center shrink-0 mt-0.5">
            {getActionIcon(log.type)}
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-zinc-900 leading-snug break-words">
              {log.action}
            </p>
            <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 mt-1 text-[11px] text-zinc-500">
              <span className="font-semibold uppercase tracking-wide text-[10px] text-zinc-600">
                {category}
              </span>
              {showRole && (
                <>
                  <span className="text-zinc-300">&middot;</span>
                  <span className="inline-flex items-center gap-1 text-zinc-700 font-medium">
                    <span className={`w-1.5 h-1.5 rounded-full ${roleDotClass}`} />
                    {log.role}
                  </span>
                </>
              )}
              <span className="text-zinc-300">&middot;</span>
              <span className="text-zinc-600 truncate max-w-[200px]">{log.adminName}</span>
              {log.target && (
                <>
                  <span className="text-zinc-300">&middot;</span>
                  <span className="font-mono text-[10px] text-zinc-500">{log.target}</span>
                </>
              )}
            </div>
          </div>
        </div>
        <span
          className="text-[11px] text-zinc-500 tabular-nums whitespace-nowrap shrink-0 pt-0.5"
          title={formatExactDateTime(log.timestamp)}
        >
          {formatActivityTime(log.timestamp)}
        </span>
      </div>
    );
  };

  // Shared Date Range Export Modal (used by both super_admin and role_dashboard views)
  const renderDateExportModal = () => {
    if (!isActivityDateModalOpen) return null;

    const isSuperAdminMode = mode === 'super_admin';
    const modalHeading = isSuperAdminMode
      ? 'Export Staff Activity by Date'
      : `Export ${targetRole || 'Staff'} Activity by Date`;

    return (
      <div
        className="fixed inset-0 z-50 bg-zinc-950/50 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto overscroll-contain"
        onClick={(e) => {
          if (e.target === e.currentTarget) setIsActivityDateModalOpen(false);
        }}
      >
        <div
          className="relative bg-white rounded-xl max-w-lg w-full max-h-[90vh] sm:max-h-[85vh] flex flex-col shadow-xl border border-zinc-200 overflow-hidden"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Header */}
          <div className="flex items-center justify-between border-b border-zinc-100 px-5 py-3.5 bg-white shrink-0">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900">{modalHeading}</h3>
              <p className="text-xs text-zinc-500 mt-0.5">
                Download audit logs as CSV filtered by date range.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setIsActivityDateModalOpen(false)}
              className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-900 hover:bg-zinc-100 transition cursor-pointer shrink-0"
              aria-label="Close export modal"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-5 space-y-4 overscroll-contain text-xs">
            {/* Role Switcher (Super Admin only) */}
            {isSuperAdminMode && (
              <div>
                <label className="text-xs font-medium text-zinc-700 block mb-1.5">
                  Staff Role
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {[
                    { id: 'all', label: 'All Staff' },
                    { id: 'Label Admin', label: 'Label Admin' },
                    { id: 'Listing + Label Admin', label: 'Listing + Label' },
                  ].map((r) => {
                    const active = activityExportRole === r.id;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => setActivityExportRole(r.id as RoleFilterOption)}
                        className={`py-2 px-2.5 rounded-lg border text-center font-medium text-xs transition cursor-pointer ${
                          active
                            ? 'border-zinc-900 bg-zinc-900 text-white'
                            : 'border-zinc-200 text-zinc-700 hover:bg-zinc-50'
                        }`}
                      >
                        {r.label}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Presets Grid */}
            <div>
              <label className="text-xs font-medium text-zinc-700 block mb-1.5">
                Date Range
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {[
                  { id: 'today', label: 'Today', desc: 'Past 24 hours' },
                  { id: 'yesterday', label: 'Yesterday', desc: 'Previous day' },
                  { id: '7days', label: 'Last 7 Days', desc: 'Past week' },
                  { id: '30days', label: 'Last 30 Days', desc: 'Past month' },
                  { id: 'all', label: 'All Time', desc: 'Full log history' },
                  { id: 'custom', label: 'Custom Range', desc: 'Select dates' },
                ].map((p) => {
                  const active = activityDatePreset === p.id;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => setActivityDatePreset(p.id as DatePresetOption)}
                      className={`p-2.5 rounded-lg border text-left transition cursor-pointer ${
                        active
                          ? 'border-zinc-900 bg-zinc-50 ring-1 ring-zinc-900'
                          : 'border-zinc-200 hover:border-zinc-300 hover:bg-zinc-50/60'
                      }`}
                    >
                      <span className="block font-semibold text-xs text-zinc-900">{p.label}</span>
                      <span className="block text-[11px] text-zinc-500 mt-0.5">{p.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Custom Date Inputs */}
            {activityDatePreset === 'custom' && (
              <div className="p-3.5 bg-zinc-50 rounded-lg border border-zinc-200 space-y-2.5">
                <div className="font-medium text-zinc-800 text-xs">Choose Start &amp; End Dates</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <div>
                    <label className="text-[11px] font-medium text-zinc-600 block mb-1">
                      From Date
                    </label>
                    <input
                      type="date"
                      value={activityCustomStart}
                      onChange={(e) => setActivityCustomStart(e.target.value)}
                      className="w-full px-3 py-1.5 bg-white border border-zinc-200 rounded-lg text-xs text-zinc-900 focus:outline-none focus:border-zinc-900"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium text-zinc-600 block mb-1">
                      To Date
                    </label>
                    <input
                      type="date"
                      value={activityCustomEnd}
                      onChange={(e) => setActivityCustomEnd(e.target.value)}
                      className="w-full px-3 py-1.5 bg-white border border-zinc-200 rounded-lg text-xs text-zinc-900 focus:outline-none focus:border-zinc-900"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Live Preview Summary */}
            <div className="p-3.5 rounded-lg bg-zinc-50 border border-zinc-200 space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium text-zinc-700">Matching records</span>
                <span className="text-xs font-semibold text-zinc-900 tabular-nums">
                  {matchingActivitiesForExport.length}{' '}
                  {matchingActivitiesForExport.length === 1 ? 'action' : 'actions'}
                </span>
              </div>
              <p className="text-[11px] text-zinc-500 leading-relaxed">
                Includes Activity ID, timestamp, role, staff name, action category, description, and
                target order or SKU.
              </p>
            </div>
          </div>

          {/* Footer */}
          <div className="border-t border-zinc-100 px-5 py-3 bg-zinc-50/70 flex items-center justify-end gap-2 text-xs shrink-0">
            <button
              type="button"
              onClick={() => setIsActivityDateModalOpen(false)}
              className="px-3.5 py-2 border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 rounded-lg font-medium transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleExecuteActivityDateExport}
              disabled={matchingActivitiesForExport.length === 0}
              className="px-4 py-2 bg-zinc-900 hover:bg-zinc-800 disabled:opacity-40 text-white rounded-lg font-medium transition cursor-pointer inline-flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="tabular-nums">
                Download CSV ({matchingActivitiesForExport.length})
              </span>
            </button>
          </div>
        </div>
      </div>
    );
  };

  // =========================================================================
  // VIEW 1: SUPER ADMIN STAFF ACTIVITY TRACKER (Admin Management Section D)
  // =========================================================================
  if (mode === 'super_admin') {
    return (
      <div className={`space-y-3 ${className}`}>
        {/* Toast Feedback */}
        {toastMsg && (
          <div className="px-3.5 py-2.5 rounded-lg bg-zinc-900 text-white text-xs font-medium flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
              <span>{toastMsg}</span>
            </div>
            <button
              type="button"
              onClick={() => setToastMsg(null)}
              className="text-zinc-400 hover:text-white p-0.5 cursor-pointer"
              aria-label="Dismiss notification"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        <div className="bg-white rounded-xl border border-zinc-200 overflow-hidden">
          {/* Compact Header */}
          <div className="px-4 sm:px-5 py-3.5 border-b border-zinc-100 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-semibold text-zinc-900">
                  {title || 'Staff Activity Tracker'}
                </h2>
                <span className="text-[11px] text-zinc-400">&middot;</span>
                <span className="text-[11px] font-medium text-emerald-700">Live updates</span>
              </div>
              <p className="text-xs text-zinc-500 mt-0.5">
                Audit recent order dispatch, label printing, and catalog updates across staff roles.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {/* Clean Neutral Role Filter Tabs */}
              <div className="inline-flex items-center bg-zinc-100 p-0.5 rounded-lg border border-zinc-200/80 text-xs">
                <button
                  type="button"
                  onClick={() => setSelectedRoleFilter('all')}
                  className={`px-2.5 py-1.5 rounded-md font-medium transition cursor-pointer ${
                    selectedRoleFilter === 'all'
                      ? 'bg-white text-zinc-900 shadow-2xs'
                      : 'text-zinc-600 hover:text-zinc-900'
                  }`}
                >
                  All Staff
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedRoleFilter('Label Admin')}
                  className={`px-2.5 py-1.5 rounded-md font-medium transition cursor-pointer inline-flex items-center gap-1.5 ${
                    selectedRoleFilter === 'Label Admin'
                      ? 'bg-white text-zinc-900 shadow-2xs'
                      : 'text-zinc-600 hover:text-zinc-900'
                  }`}
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
                  <span>Label Admin</span>
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedRoleFilter('Listing + Label Admin')}
                  className={`px-2.5 py-1.5 rounded-md font-medium transition cursor-pointer inline-flex items-center gap-1.5 ${
                    selectedRoleFilter === 'Listing + Label Admin'
                      ? 'bg-white text-zinc-900 shadow-2xs'
                      : 'text-zinc-600 hover:text-zinc-900'
                  }`}
                >
                  <span className="w-1.5 h-1.5 rounded-full bg-blue-600" />
                  <span>Listing + Label Admin</span>
                </button>
              </div>

              {/* Export Active Filter CSV */}
              <button
                type="button"
                onClick={() => handleExportCSV(selectedRoleFilter)}
                className="px-3 py-1.5 rounded-lg text-xs font-medium bg-white text-zinc-700 hover:bg-zinc-50 border border-zinc-200 transition inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                title={`Export ${
                  selectedRoleFilter === 'all' ? 'All Staff' : selectedRoleFilter
                } activity logs to CSV`}
              >
                <Download className="w-3.5 h-3.5 text-zinc-500" />
                <span>
                  Export {selectedRoleFilter === 'all' ? 'All Staff' : selectedRoleFilter} CSV
                </span>
              </button>

              {/* Export by Date */}
              <button
                type="button"
                onClick={() => {
                  setActivityExportRole(selectedRoleFilter);
                  setIsActivityDateModalOpen(true);
                }}
                className="px-3 py-1.5 rounded-lg text-xs font-medium bg-zinc-900 text-white hover:bg-zinc-800 transition inline-flex items-center gap-1.5 cursor-pointer shrink-0"
                title="Export staff activity CSV filtered by date range"
              >
                <Calendar className="w-3.5 h-3.5 text-zinc-300" />
                <span>Export by Date</span>
              </button>
            </div>
          </div>

          {/* Content: Dual Side-by-Side Panels or Single Role List */}
          <div className="p-4 sm:p-5">
            {selectedRoleFilter === 'all' ? (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                {/* 1. Label Admin Panel */}
                <div className="rounded-lg border border-zinc-200 bg-zinc-50/40 p-4 flex flex-col">
                  <div className="flex items-start justify-between gap-2 pb-3 border-b border-zinc-200/80">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="w-2 h-2 rounded-full bg-emerald-600 shrink-0" />
                        <h3 className="text-xs font-semibold text-zinc-900">Label Admin</h3>
                        <span className="text-[11px] text-zinc-500 tabular-nums">
                          {showAllLabelLogs
                            ? `All ${allLabelAdminLogs.length}`
                            : 'Last 5 Actions'}
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-500 mt-0.5 pl-4">
                        Orders, AWBs &amp; dispatch labels
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleExportCSV('Label Admin')}
                      className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-white text-zinc-700 hover:bg-zinc-100 border border-zinc-200 transition inline-flex items-center gap-1 cursor-pointer shrink-0"
                      title="Export Label Admin activity to CSV"
                    >
                      <Download className="w-3 h-3 text-zinc-500" />
                      <span>Export CSV</span>
                    </button>
                  </div>

                  {visibleLabelLogs.length === 0 ? (
                    <p className="py-6 text-center text-xs text-zinc-400">
                      No Label Admin actions recorded yet.
                    </p>
                  ) : (
                    <div className="divide-y divide-zinc-200/60 mt-1">
                      {visibleLabelLogs.map((log) => renderActivityRow(log, false))}
                    </div>
                  )}

                  {allLabelAdminLogs.length > 5 && (
                    <div className="pt-2.5 mt-auto border-t border-zinc-200/60 flex items-center justify-between text-[11px]">
                      <span className="text-zinc-500 tabular-nums">
                        Showing {visibleLabelLogs.length} of {allLabelAdminLogs.length} actions
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowAllLabelLogs((prev) => !prev)}
                        className="font-medium text-zinc-700 hover:text-zinc-950 transition cursor-pointer"
                      >
                        {showAllLabelLogs
                          ? 'Show last 5'
                          : `View all (${allLabelAdminLogs.length})`}
                      </button>
                    </div>
                  )}
                </div>

                {/* 2. Listing + Label Admin Panel */}
                <div className="rounded-lg border border-zinc-200 bg-zinc-50/40 p-4 flex flex-col">
                  <div className="flex items-start justify-between gap-2 pb-3 border-b border-zinc-200/80">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="w-2 h-2 rounded-full bg-blue-600 shrink-0" />
                        <h3 className="text-xs font-semibold text-zinc-900">
                          Listing + Label Admin
                        </h3>
                        <span className="text-[11px] text-zinc-500 tabular-nums">
                          {showAllListingLogs
                            ? `All ${allListingAdminLogs.length}`
                            : 'Last 5 Actions'}
                        </span>
                      </div>
                      <p className="text-[11px] text-zinc-500 mt-0.5 pl-4">
                        Catalog, inventory &amp; labels desk
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleExportCSV('Listing + Label Admin')}
                      className="px-2.5 py-1 rounded-md text-[11px] font-medium bg-white text-zinc-700 hover:bg-zinc-100 border border-zinc-200 transition inline-flex items-center gap-1 cursor-pointer shrink-0"
                      title="Export Listing + Label Admin activity to CSV"
                    >
                      <Download className="w-3 h-3 text-zinc-500" />
                      <span>Export CSV</span>
                    </button>
                  </div>

                  {visibleListingLogs.length === 0 ? (
                    <p className="py-6 text-center text-xs text-zinc-400">
                      No Listing + Label Admin actions recorded yet.
                    </p>
                  ) : (
                    <div className="divide-y divide-zinc-200/60 mt-1">
                      {visibleListingLogs.map((log) => renderActivityRow(log, false))}
                    </div>
                  )}

                  {allListingAdminLogs.length > 5 && (
                    <div className="pt-2.5 mt-auto border-t border-zinc-200/60 flex items-center justify-between text-[11px]">
                      <span className="text-zinc-500 tabular-nums">
                        Showing {visibleListingLogs.length} of {allListingAdminLogs.length} actions
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowAllListingLogs((prev) => !prev)}
                        className="font-medium text-zinc-700 hover:text-zinc-950 transition cursor-pointer"
                      >
                        {showAllListingLogs
                          ? 'Show last 5'
                          : `View all (${allListingAdminLogs.length})`}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              /* Single Role Filter View */
              <div>
                <div className="flex items-center justify-between pb-2.5 border-b border-zinc-100 text-xs">
                  <div className="flex items-center gap-2">
                    <span
                      className={`w-2 h-2 rounded-full ${
                        selectedRoleFilter === 'Label Admin' ? 'bg-emerald-600' : 'bg-blue-600'
                      }`}
                    />
                    <span className="font-semibold text-zinc-900">{selectedRoleFilter}</span>
                    <span className="text-zinc-400">&middot;</span>
                    <span className="text-zinc-500 tabular-nums">
                      {showAllSingleLogs
                        ? `Showing all ${allSingleRoleLogs.length} actions`
                        : `Last ${Math.min(5, allSingleRoleLogs.length)} of ${allSingleRoleLogs.length} actions`}
                    </span>
                  </div>
                  {allSingleRoleLogs.length > 5 && (
                    <button
                      type="button"
                      onClick={() => setShowAllSingleLogs((prev) => !prev)}
                      className="font-medium text-zinc-700 hover:text-zinc-950 transition cursor-pointer"
                    >
                      {showAllSingleLogs
                        ? 'Show last 5'
                        : `View all (${allSingleRoleLogs.length})`}
                    </button>
                  )}
                </div>

                {visibleSingleRoleLogs.length === 0 ? (
                  <p className="py-8 text-center text-xs text-zinc-400">
                    No activity recorded for {selectedRoleFilter} yet.
                  </p>
                ) : (
                  <div className="divide-y divide-zinc-100 mt-1">
                    {visibleSingleRoleLogs.map((log) => renderActivityRow(log, false))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {renderDateExportModal()}
      </div>
    );
  }

  // =========================================================================
  // VIEW 2: ROLE DASHBOARD (Orders Desk & Product Catalog Staff Views)
  // =========================================================================
  const isLabel = targetRole === 'Label Admin';
  const roleDot = isLabel ? 'bg-emerald-600' : 'bg-blue-600';
  const defaultTitle = isLabel
    ? 'Label Admin Activity Monitor'
    : 'Listing + Label Admin Activity Monitor';
  const deskSubtitle = isLabel
    ? 'Orders desk & 4x6 shipping fulfillment'
    : 'Product catalog & shipping labels desk';

  return (
    <div className={`bg-white rounded-xl border border-zinc-200 overflow-hidden ${className}`}>
      {/* Toast Feedback */}
      {toastMsg && (
        <div className="mx-4 mt-4 px-3.5 py-2.5 rounded-lg bg-zinc-900 text-white text-xs font-medium flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>{toastMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setToastMsg(null)}
            className="text-zinc-400 hover:text-white p-0.5 cursor-pointer"
            aria-label="Dismiss notification"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Header */}
      <div className="px-4 sm:px-5 py-3.5 border-b border-zinc-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className={`w-2 h-2 rounded-full ${roleDot} shrink-0`} />
            <h3 className="text-sm font-semibold text-zinc-900">{title || defaultTitle}</h3>
            <span className="text-[11px] text-zinc-400">&middot;</span>
            <span className="text-[11px] text-zinc-500 tabular-nums">
              {showAllSingleLogs
                ? `All ${allSingleRoleLogs.length} actions`
                : 'Last 5 Actions'}
            </span>
          </div>
          <p className="text-xs text-zinc-500 mt-0.5 pl-4">
            {deskSubtitle} &middot; Recorded for Super Admin audit history
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs flex-wrap">
          <button
            type="button"
            onClick={() => handleExportCSV(targetRole)}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-zinc-200 text-zinc-700 font-medium hover:bg-zinc-50 transition cursor-pointer"
            title={`Export ${targetRole || 'Staff'} Activity Logs to CSV`}
          >
            <Download className="w-3.5 h-3.5 text-zinc-500" />
            <span>Export CSV</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setActivityExportRole(
                targetRole === 'Label Admin' || targetRole === 'Listing + Label Admin'
                  ? targetRole
                  : 'all'
              );
              setIsActivityDateModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-900 text-white font-medium hover:bg-zinc-800 transition cursor-pointer"
            title="Export activity filtered by date range"
          >
            <Calendar className="w-3.5 h-3.5 text-zinc-300" />
            <span>By Date</span>
          </button>
        </div>
      </div>

      {/* Activity Rows */}
      <div className="px-4 sm:px-5 py-2">
        {visibleSingleRoleLogs.length === 0 ? (
          <p className="py-6 text-center text-xs text-zinc-400">
            No recent staff activity recorded yet.
          </p>
        ) : (
          <div className="divide-y divide-zinc-100">
            {visibleSingleRoleLogs.map((log) => renderActivityRow(log, false))}
          </div>
        )}

        {allSingleRoleLogs.length > 5 && (
          <div className="py-2.5 border-t border-zinc-100 flex items-center justify-between text-[11px]">
            <span className="text-zinc-500 tabular-nums">
              Showing {visibleSingleRoleLogs.length} of {allSingleRoleLogs.length} actions
            </span>
            <button
              type="button"
              onClick={() => setShowAllSingleLogs((prev) => !prev)}
              className="font-medium text-zinc-700 hover:text-zinc-950 transition cursor-pointer"
            >
              {showAllSingleLogs
                ? 'Show last 5'
                : `View all (${allSingleRoleLogs.length})`}
            </button>
          </div>
        )}
      </div>

      {renderDateExportModal()}
    </div>
  );
};
