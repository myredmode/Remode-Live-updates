import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { getAdminAuthHeaders as buildAdminAuthHeaders } from '../../utils/authSession';
import {
  Search,
  Filter,
  CheckCircle2,
  Clock,
  Package,
  Truck,
  XCircle,
  MessageSquare,
  Printer,
  Eye,
  Send,
  X,
  RotateCcw,
  Check,
  Tag,
  FileText,
  ExternalLink,
  Phone,
  Calendar,
  AlertTriangle,
  SlidersHorizontal,
  ChevronDown,
  Download,
  AlertOctagon,
  Loader2,
  Flag,
  RefreshCw,
  Wifi,
  WifiOff,
  ShieldAlert,
  UserCheck,
  ChevronRight,
  ChevronLeft,
  ArrowUpDown,
  PauseCircle,
  Layers,
  CheckSquare,
  Copy,
} from 'lucide-react';
import { Order, WhatsAppHealthState, WhatsAppMessageLog } from '../../types';
import { useStore } from '../../context/StoreContext';
import { OrderPrintModal } from './OrderPrintModal';
import { WhatsAppOrderModal } from './WhatsAppOrderModal';
import { OrderActivityLog } from './OrderActivityLog';
import { logAdminActivity } from '../../utils/activityLogger';
import { getOrderAwbNumber, hasRealDelhiveryAwb } from '../../utils/barcode128';
import {
  FINALIZED_CANCELLATION_REASONS,
  normalizeCancellationReason,
} from '../../utils/cancellationReasons';

export type PrimaryOrderStatus = 'ALL' | 'Upcoming' | 'Confirmed' | 'RTD' | 'In Transit' | 'Completed' | 'Cancelled';

interface OrderManagementPanelProps {
  initialStatus?: PrimaryOrderStatus;
}

export const OrderManagementPanel: React.FC<OrderManagementPanelProps> = ({ initialStatus = 'Upcoming' }) => {
  const {
    orders,
    confirmCustomerOrder,
    confirmOrderManually,
    confirmOrdersBulk,
    cancelOrderAtomically,
    retryOrderWhatsApp,
    markOrderForFollowUp,
    generateDelhiveryAwbForConfirmedOrder,
    downloadShippingLabelForOrder,
    generateShippingLabelAndMoveToRtd,
    generateShippingLabelsBulk,
    downloadBatchShippingLabels,
    updateOrderRtdStatus,
    runOrderLifecycleSync,
    runCourierTrackingSync,
    bulkCancelOrders,
    updateOrderStatus,
    updateWhatsAppSettings,
    settings,
    exportOrdersToCSV,
    markOrderAsRto,
    setCustomerCodOverride,
    getCustomerCodEligibility,
  } = useStore();

  // Primary Status Tab
  const [activeStatus, setActiveStatus] = useState<PrimaryOrderStatus>(initialStatus);

  // Live 60s clock for accurate 48-hour COD confirmation countdowns
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowTick(Date.now()), 60000);
    return () => window.clearInterval(id);
  }, []);

  // Search, Multi-Select Filters, Date, Sort, Export Dropdowns & Pagination
  const [searchQuery, setSearchQuery] = useState('');
  const [searchScope, setSearchScope] = useState<'SECTION' | 'ALL'>('SECTION');
  const [openMenu, setOpenMenu] = useState<'filters' | 'date' | 'sort' | 'export' | null>(null);
  const [selectedFilters, setSelectedFilters] = useState<string[]>([]);
  const [dateFilter, setDateFilter] = useState<
    'ALL' | 'TODAY' | 'YESTERDAY' | 'LAST_7_DAYS' | 'LAST_30_DAYS' | 'CUSTOM'
  >('ALL');
  const [customDateFrom, setCustomDateFrom] = useState<string>('');
  const [customDateTo, setCustomDateTo] = useState<string>('');
  const [sortBy, setSortBy] = useState<'NEWEST' | 'OLDEST' | 'AMOUNT_HIGH' | 'AMOUNT_LOW'>('NEWEST');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const PAGE_SIZE = 20;

  const toggleFilterOption = (filterKey: string) => {
    setSelectedFilters((prev) =>
      prev.includes(filterKey) ? prev.filter((k) => k !== filterKey) : [...prev, filterKey]
    );
  };

  const clearAllFilters = () => {
    setSelectedFilters([]);
    setDateFilter('ALL');
    setCustomDateFrom('');
    setCustomDateTo('');
    setSearchQuery('');
    setSearchScope('SECTION');
    setCurrentPage(1);
  };

  // Close toolbar dropdowns on Escape key
  useEffect(() => {
    if (!openMenu) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openMenu]);

  // Reset pagination whenever active section, search, filters, date, or sort changes
  useEffect(() => {
    setCurrentPage(1);
  }, [activeStatus, searchQuery, searchScope, selectedFilters, dateFilter, customDateFrom, customDateTo, sortBy]);

  // Real Backend WhatsApp API Health Indicator & Automation Toggle
  const [waHealth, setWaHealth] = useState<WhatsAppHealthState | null>(null);
  const [waHealthLoading, setWaHealthLoading] = useState<boolean>(false);
  const isWaAutomationOn = settings.whatsappSettings?.enabled !== false;

  // Hybrid Confirmation Action States & Modals
  const [manualConfirmOrder, setManualConfirmOrder] = useState<Order | null>(null);
  const [manualConfirmChecked, setManualConfirmChecked] = useState<boolean>(false);
  const [manualConfirmSource, setManualConfirmSource] =
    useState<NonNullable<Order['confirmationSource']>>('Phone Call');
  const [manualConfirmNote, setManualConfirmNote] = useState<string>('');
  const [isSubmittingManualConfirm, setIsSubmittingManualConfirm] = useState<boolean>(false);

  const [singleCancelOrder, setSingleCancelOrder] = useState<Order | null>(null);
  const [singleCancelCategory, setSingleCancelCategory] =
    useState<NonNullable<Order['cancellationCategory']>>('admin_cancelled');
  const [singleCancelReason, setSingleCancelReason] = useState<string>('Cancelled by admin');
  const [isSubmittingSingleCancel, setIsSubmittingSingleCancel] = useState<boolean>(false);

  const [retryingWaOrderId, setRetryingWaOrderId] = useState<string | null>(null);
  const [togglingFollowUpOrderId, setTogglingFollowUpOrderId] = useState<string | null>(null);

  // Bulk Selection, Label Automation, RTD & Tracking Loading States
  const [selectedOrderIds, setSelectedOrderIds] = useState<string[]>([]);
  const [verifyingAwb, setVerifyingAwb] = useState<string | null>(null);
  const [isSyncingAllScans, setIsSyncingAllScans] = useState(false);
  const [downloadingLabelOrderId, setDownloadingLabelOrderId] = useState<string | null>(null);
  const [generatingAwbOrderId, setGeneratingAwbOrderId] = useState<string | null>(null);
  const [generatingLabelOrderId, setGeneratingLabelOrderId] = useState<string | null>(null);
  const [isBulkDownloadingLabels, setIsBulkDownloadingLabels] = useState(false);
  const [isBulkGeneratingLabels, setIsBulkGeneratingLabels] = useState(false);
  const [isBulkConfirming, setIsBulkConfirming] = useState(false);
  const [isRunningLifecycleSync, setIsRunningLifecycleSync] = useState(false);
  const [isRunningTrackingSync, setIsRunningTrackingSync] = useState(false);
  const [updatingRtdOrderId, setUpdatingRtdOrderId] = useState<string | null>(null);
  const [isBulkModalOpen, setIsBulkModalOpen] = useState(false);
  const [bulkActionType, setBulkActionType] = useState<'CANCEL'>('CANCEL');

  // Modals & Drawers
  const [selectedOrderForDetails, setSelectedOrderForDetails] = useState<Order | null>(null);
  const [detailWhatsAppLogs, setDetailWhatsAppLogs] = useState<WhatsAppMessageLog[]>([]);
  const [detailWhatsAppLogsLoading, setDetailWhatsAppLogsLoading] = useState(false);
  const [selectedOrderForWhatsApp, setSelectedOrderForWhatsApp] = useState<Order | null>(null);
  const [selectedOrderForPrint, setSelectedOrderForPrint] = useState<Order | null>(null);
  const [selectedBulkOrdersForPrint, setSelectedBulkOrdersForPrint] = useState<Order[] | null>(null);
  const [isBulkStatusMenuOpen, setIsBulkStatusMenuOpen] = useState(false);
  const [printModalTab, setPrintModalTab] = useState<'invoice' | 'packing' | 'label' | 'both'>('invoice');
  const [isRtoDropdownOpen, setIsRtoDropdownOpen] = useState(false);

  const getAdminAuthHeaders = (): Record<string, string> => {
    return buildAdminAuthHeaders(false);
  };

  useEffect(() => {
    if (!selectedOrderForDetails?.id) {
      setDetailWhatsAppLogs([]);
      return;
    }
    let cancelled = false;
    setDetailWhatsAppLogsLoading(true);
    const q = encodeURIComponent(selectedOrderForDetails.id);
    fetch(`/api/admin/whatsapp/logs?q=${q}`, {
      headers: buildAdminAuthHeaders(false),
      credentials: 'include',
    })
      .then((res) => res.json().catch(() => null))
      .then((data) => {
        if (cancelled) return;
        const rawLogs: WhatsAppMessageLog[] = Array.isArray(data?.logs) ? data.logs : [];
        const targetId = selectedOrderForDetails.id.replace(/^#/, '').toUpperCase();
        const exact = rawLogs.filter(
          (l) => String(l.orderId || '').replace(/^#/, '').toUpperCase() === targetId
        );
        setDetailWhatsAppLogs(exact);
      })
      .catch(() => {
        if (!cancelled) setDetailWhatsAppLogs([]);
      })
      .finally(() => {
        if (!cancelled) setDetailWhatsAppLogsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedOrderForDetails?.id]);

  const fetchWhatsAppHealth = useCallback(async (forceRefresh = false) => {
    setWaHealthLoading(true);
    try {
      const url = forceRefresh ? '/api/admin/whatsapp/health?refresh=1' : '/api/admin/whatsapp/health';
      const res = await fetch(url, {
        headers: getAdminAuthHeaders(),
        credentials: 'include',
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.status) {
        setWaHealth({
          status: data.status,
          automationEnabled: Boolean(data.automationEnabled),
          checkedAt: data.checkedAt || new Date().toISOString(),
          message: data.message || '',
          verifiedName: data.verifiedName,
          displayPhoneNumber: data.displayPhoneNumber,
          httpStatus: data.httpStatus,
        });
      } else {
        setWaHealth({
          status: 'Temporarily Unavailable',
          automationEnabled: isWaAutomationOn,
          checkedAt: new Date().toISOString(),
          message: data?.message || 'Unable to verify Meta WhatsApp Cloud API health.',
        });
      }
    } catch {
      setWaHealth({
        status: 'Temporarily Unavailable',
        automationEnabled: isWaAutomationOn,
        checkedAt: new Date().toISOString(),
        message: 'Could not reach health endpoint. Manual order confirmation remains fully operational.',
      });
    } finally {
      setWaHealthLoading(false);
    }
  }, [isWaAutomationOn]);

  useEffect(() => {
    void fetchWhatsAppHealth(false);
  }, [fetchWhatsAppHealth]);

  // Active detail order kept synchronized with live store updates
  const activeDetailOrder = useMemo(() => {
    if (!selectedOrderForDetails) return null;
    return orders.find((o) => o.id === selectedOrderForDetails.id) || selectedOrderForDetails;
  }, [selectedOrderForDetails, orders]);

  const RTO_REASONS = [
    'Customer Refused Delivery',
    'Wrong Address',
    'Customer Not Available',
    'Cash Not Ready',
    'Address Untraceable',
  ];

  // Quick Action Notification Toast
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'info' | 'error' } | null>(null);

  // Dedicated Date Range Export CSV Modal State
  const [isDateExportModalOpen, setIsDateExportModalOpen] = useState(false);
  const [exportDatePreset, setExportDatePreset] = useState<
    'all' | 'today' | 'yesterday' | '7days' | '30days' | 'this_month' | 'last_month' | 'custom'
  >('30days');
  const [exportCustomStart, setExportCustomStart] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 30);
    return d.toISOString().slice(0, 10);
  });
  const [exportCustomEnd, setExportCustomEnd] = useState(() => new Date().toISOString().slice(0, 10));
  const [exportStatusScope, setExportStatusScope] = useState<PrimaryOrderStatus>('ALL');

  // Lock background scroll when date export modal is open
  React.useEffect(() => {
    if (isDateExportModalOpen) {
      const orig = document.body.style.overflow;
      document.body.style.overflow = 'hidden';
      const handleEsc = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setIsDateExportModalOpen(false);
      };
      window.addEventListener('keydown', handleEsc);
      return () => {
        document.body.style.overflow = orig;
        window.removeEventListener('keydown', handleEsc);
      };
    }
  }, [isDateExportModalOpen]);

  const showToast = (message: string, type: 'success' | 'info' | 'error' = 'success') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 4000);
  };

  // Status Mapping Logic (Preserving all approved stages + Manual Follow-Up in Upcoming)
  const mapOrderToPrimaryStatus = (order: Order): PrimaryOrderStatus => {
    const rawStatus = (order.orderStatus || '').toLowerCase();
    const isConfirmed = order.customerConfirmed === true || rawStatus === 'confirmed';

    if (rawStatus.includes('cancel') || rawStatus.includes('expire') || order.isExpired === true) {
      return 'Cancelled';
    }
    if (rawStatus.includes('deliver') || rawStatus === 'completed') {
      return 'Completed';
    }
    if (
      rawStatus.includes('transit') ||
      rawStatus.includes('shipped') ||
      rawStatus.includes('out for delivery') ||
      rawStatus.includes('picked up')
    ) {
      return 'In Transit';
    }
    if (
      rawStatus === 'rtd' ||
      rawStatus.includes('ready to ship') ||
      rawStatus.includes('ready to dispatch') ||
      rawStatus === 'booked'
    ) {
      return 'RTD';
    }
    if (isConfirmed) {
      return 'Confirmed';
    }
    // Unconfirmed orders (including 23h reminded & needsManualFollowUp) stay in Upcoming and never auto-ship
    return 'Upcoming';
  };

  // Counts for each of the Primary Statuses
  const statusCounts = useMemo(() => {
    const counts: Record<PrimaryOrderStatus, number> = {
      ALL: orders.length,
      Upcoming: 0,
      Confirmed: 0,
      RTD: 0,
      'In Transit': 0,
      Completed: 0,
      Cancelled: 0,
    };

    orders.forEach((order) => {
      const cat = mapOrderToPrimaryStatus(order);
      counts[cat]++;
    });

    return counts;
  }, [orders]);

  // Filtered & Sorted Orders for Current Section (or All Orders when scope is ALL)
  const filteredOrders = useMemo(() => {
    const paymentSelections = selectedFilters.filter((f) => f === 'COD' || f === 'Prepaid');
    const confirmSelections = selectedFilters.filter((f) =>
      [
        'WHATSAPP_CONFIRMED',
        'WA_FAILED',
        'WAITING_CONFIRMATION',
        'MANUALLY_CONFIRMED',
        'AUTO_CONFIRMED',
      ].includes(f)
    );
    const paymentVerifSelections = selectedFilters.filter(
      (f) => f === 'PAYMENT_VERIFIED' || f === 'PAYMENT_PENDING'
    );
    const cancelReasonSelections = selectedFilters
      .filter((f) => f.startsWith('CANCEL_REASON::'))
      .map((f) => f.slice('CANCEL_REASON::'.length));

    const effectiveScopeAll = activeStatus === 'ALL' || (Boolean(searchQuery.trim()) && searchScope === 'ALL');

    const matches = orders.filter((order) => {
      const orderCat = mapOrderToPrimaryStatus(order);

      // 1. Section check
      if (!effectiveScopeAll && orderCat !== activeStatus) {
        return false;
      }

      // 2. Search (Order ID, Customer Name, Phone, City, Item, AWB)
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase().trim();
        const idMatch = order.id.toLowerCase().includes(q);
        const nameMatch = (order.customer?.name || '').toLowerCase().includes(q);
        const phoneMatch = (order.customer?.phone || order.customer?.mobile || '').toLowerCase().includes(q);
        const cityMatch = (order.customer?.city || '').toLowerCase().includes(q);
        const itemsMatch = (order.items || []).some(
          (item) =>
            item.name.toLowerCase().includes(q) ||
            (item.sku && item.sku.toLowerCase().includes(q))
        );
        const awbMatch = (order.awb_number || '').toLowerCase().includes(q);

        if (!idMatch && !nameMatch && !phoneMatch && !cityMatch && !itemsMatch && !awbMatch) {
          return false;
        }
      }

      // 3. Multi-select Payment Mode Filter (OR within group)
      if (paymentSelections.length > 0) {
        const mode = order.paymentMode === 'Prepaid' ? 'Prepaid' : 'COD';
        if (!paymentSelections.includes(mode)) return false;
      }

      // 4. Multi-select Confirmation & WhatsApp Status Filter (OR within group)
      if (confirmSelections.length > 0) {
        const isConfirmedOrd =
          order.customerConfirmed === true ||
          orderCat === 'Confirmed' ||
          orderCat === 'RTD' ||
          orderCat === 'In Transit' ||
          orderCat === 'Completed';
        const isWaFailed =
          order.whatsappStatus === 'Failed' || order.whatsappDeliveryStatus === 'failed';
        const isAutoPrepaidConfirmed =
          isConfirmedOrd && order.confirmationMethod === 'Auto-8AM-Prepaid';
        const isManualConfirmed =
          isConfirmedOrd &&
          !isAutoPrepaidConfirmed &&
          (order.confirmationMethod === 'Manual' ||
            String(order.codVerifiedBy || '').toLowerCase().includes('manual') ||
            String(order.codVerifiedBy || '').toLowerCase().includes('phone') ||
            String(order.codVerifiedBy || '').toLowerCase().includes('admin'));
        const isWhatsAppConfirmed =
          isConfirmedOrd &&
          !isManualConfirmed &&
          !isAutoPrepaidConfirmed &&
          (order.confirmationMethod === 'WhatsApp' ||
            order.whatsappReply === 'YES' ||
            order.whatsappStatus === 'Confirmed' ||
            order.customerConfirmed === true);
        const isWaitingConfirmation = orderCat === 'Upcoming' && !isConfirmedOrd;

        const matchesAnyConfirm = confirmSelections.some((key) => {
          if (key === 'WHATSAPP_CONFIRMED') return isWhatsAppConfirmed;
          if (key === 'WA_FAILED') return isWaFailed;
          if (key === 'WAITING_CONFIRMATION') return isWaitingConfirmation;
          if (key === 'MANUALLY_CONFIRMED') return isManualConfirmed;
          if (key === 'AUTO_CONFIRMED') return isAutoPrepaidConfirmed;
          return false;
        });

        if (!matchesAnyConfirm) return false;
      }

      // 5. Multi-select Payment Verification Filter (OR within group)
      if (paymentVerifSelections.length > 0) {
        const isVerified = order.paymentVerified === true || order.paymentStatus === 'Paid';
        const matchesVerif = paymentVerifSelections.some((key) => {
          if (key === 'PAYMENT_VERIFIED') return isVerified;
          if (key === 'PAYMENT_PENDING') return !isVerified;
          return false;
        });
        if (!matchesVerif) return false;
      }

      // 5b. Multi-select Cancellation Reason Filter (Exact 7 Finalized Reasons)
      if (cancelReasonSelections.length > 0) {
        if (orderCat !== 'Cancelled') return false;
        const normalizedOrderReason = normalizeCancellationReason(
          order.cancellationReasonExact || order.cancellationReason || order.whatsappReply
        );
        if (!cancelReasonSelections.includes(normalizedOrderReason)) return false;
      }

      // 6. Date Filter (including Last 30 Days & Custom Range)
      if (dateFilter !== 'ALL') {
        const orderTime = new Date(order.createdAt).getTime();
        if (isNaN(orderTime)) return false;
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
        const oneDayMs = 24 * 60 * 60 * 1000;

        if (dateFilter === 'TODAY') {
          if (orderTime < startOfToday) return false;
        } else if (dateFilter === 'YESTERDAY') {
          if (orderTime < startOfToday - oneDayMs || orderTime >= startOfToday) return false;
        } else if (dateFilter === 'LAST_7_DAYS') {
          if (orderTime < startOfToday - 7 * oneDayMs) return false;
        } else if (dateFilter === 'LAST_30_DAYS') {
          if (orderTime < startOfToday - 30 * oneDayMs) return false;
        } else if (dateFilter === 'CUSTOM') {
          if (customDateFrom) {
            const fromTs = new Date(customDateFrom).setHours(0, 0, 0, 0);
            if (orderTime < fromTs) return false;
          }
          if (customDateTo) {
            const toTs = new Date(customDateTo).setHours(23, 59, 59, 999);
            if (orderTime > toTs) return false;
          }
        }
      }

      return true;
    });

    // 7. Sort
    return [...matches].sort((a, b) => {
      if (sortBy === 'OLDEST') {
        return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      }
      if (sortBy === 'AMOUNT_HIGH') {
        return (b.total || 0) - (a.total || 0);
      }
      if (sortBy === 'AMOUNT_LOW') {
        return (a.total || 0) - (b.total || 0);
      }
      // Default: NEWEST
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
  }, [
    orders,
    activeStatus,
    searchQuery,
    searchScope,
    selectedFilters,
    dateFilter,
    customDateFrom,
    customDateTo,
    sortBy,
  ]);

  const totalPages = Math.max(1, Math.ceil(filteredOrders.length / PAGE_SIZE));
  const safeCurrentPage = Math.min(currentPage, totalPages);
  const paginatedOrders = useMemo(() => {
    const startIdx = (safeCurrentPage - 1) * PAGE_SIZE;
    return filteredOrders.slice(startIdx, startIdx + PAGE_SIZE);
  }, [filteredOrders, safeCurrentPage]);

  const activeSectionTitle = useMemo(() => {
    switch (activeStatus) {
      case 'ALL':
        return 'All Orders';
      case 'Upcoming':
        return 'Upcoming Orders';
      case 'Confirmed':
        return 'Confirmed Orders';
      case 'RTD':
        return 'RTD Orders';
      case 'In Transit':
        return 'In Transit Orders';
      case 'Completed':
        return 'Completed Orders';
      case 'Cancelled':
        return 'Cancelled Orders';
      default:
        return 'Orders';
    }
  }, [activeStatus]);

  const dateFilterLabel = useMemo(() => {
    switch (dateFilter) {
      case 'TODAY':
        return 'Today';
      case 'YESTERDAY':
        return 'Yesterday';
      case 'LAST_7_DAYS':
        return 'Last 7 Days';
      case 'LAST_30_DAYS':
        return 'Last 30 Days';
      case 'CUSTOM':
        return customDateFrom || customDateTo ? 'Custom Range' : 'Date';
      default:
        return 'Date';
    }
  }, [dateFilter, customDateFrom, customDateTo]);

  const sortLabel = useMemo(() => {
    switch (sortBy) {
      case 'OLDEST':
        return 'Oldest First';
      case 'AMOUNT_HIGH':
        return 'Highest Amount';
      case 'AMOUNT_LOW':
        return 'Lowest Amount';
      default:
        return 'Newest First';
    }
  }, [sortBy]);

  // Compute matching orders and stats specifically for the Date Range Export Modal
  const matchingOrdersForExport = useMemo(() => {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const oneDayMs = 24 * 60 * 60 * 1000;

    return orders.filter((o) => {
      // 1. Status scope filter inside export modal
      if (exportStatusScope !== 'ALL') {
        const cat = mapOrderToPrimaryStatus(o);
        if (cat !== exportStatusScope) return false;
      }

      // 2. Date filtering
      const t = new Date(o.createdAt).getTime();
      if (isNaN(t)) return false;

      switch (exportDatePreset) {
        case 'today':
          return t >= startOfToday;
        case 'yesterday':
          return t >= startOfToday - oneDayMs && t < startOfToday;
        case '7days':
          return t >= startOfToday - 7 * oneDayMs;
        case '30days':
          return t >= startOfToday - 30 * oneDayMs;
        case 'this_month': {
          const d = new Date(t);
          return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth();
        }
        case 'last_month': {
          const d = new Date(t);
          const prevMonth = now.getMonth() === 0 ? 11 : now.getMonth() - 1;
          const prevYear = now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
          return d.getFullYear() === prevYear && d.getMonth() === prevMonth;
        }
        case 'custom': {
          if (exportCustomStart) {
            const startT = new Date(exportCustomStart).setHours(0, 0, 0, 0);
            if (t < startT) return false;
          }
          if (exportCustomEnd) {
            const endT = new Date(exportCustomEnd).setHours(23, 59, 59, 999);
            if (t > endT) return false;
          }
          return true;
        }
        default:
          return true;
      }
    });
  }, [orders, exportDatePreset, exportCustomStart, exportCustomEnd, exportStatusScope]);

  const exportStats = useMemo(() => {
    const totalRev = matchingOrdersForExport.reduce((acc, o) => acc + (o.total || 0), 0);
    const totalQty = matchingOrdersForExport.reduce(
      (acc, o) => acc + o.items.reduce((s, it) => s + (it.quantity || 1), 0),
      0
    );
    return { revenue: totalRev, items: totalQty };
  }, [matchingOrdersForExport]);

  const handleExecuteDateExport = () => {
    if (matchingOrdersForExport.length === 0) {
      showToast('No orders found for the selected date range.', 'info');
      return;
    }
    const result = exportOrdersToCSV(matchingOrdersForExport, {
      preset: exportDatePreset,
      startDate: exportCustomStart,
      endDate: exportCustomEnd,
    });
    showToast(`Exported ${result.count} order(s) for date range (${exportDatePreset}) to CSV!`);
    logAdminActivity({
      action: `Exported ${result.count} orders to CSV (Date Range: ${exportDatePreset})`,
      type: 'manifest_download',
      target: 'Orders CSV',
    });
    setIsDateExportModalOpen(false);
  };

  // Bulk Selection Handlers
  const isAllSelected = useMemo(() => {
    if (filteredOrders.length === 0) return false;
    return filteredOrders.every((o) => selectedOrderIds.includes(o.id));
  }, [filteredOrders, selectedOrderIds]);

  const toggleSelectAll = () => {
    if (isAllSelected) {
      setSelectedOrderIds([]);
    } else {
      setSelectedOrderIds(filteredOrders.map((o) => o.id));
    }
  };

  const toggleSelectOrder = (orderId: string) => {
    setSelectedOrderIds((prev) =>
      prev.includes(orderId) ? prev.filter((id) => id !== orderId) : [...prev, orderId]
    );
  };

  const clearSelection = () => {
    setSelectedOrderIds([]);
  };

  // Generate / Retry Real Delhivery AWB for a Confirmed order (Strictly keeps order in Confirmed — NEVER moves to RTD)
  const handleGenerateRealAwb = async (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setGeneratingAwbOrderId(order.id);
    try {
      const res = await generateDelhiveryAwbForConfirmedOrder(order);
      if (res.success && res.awb) {
        showToast(
          res.alreadyExists
            ? `Order ${order.id} already has real Delhivery AWB #${res.awb}. Download Shipping Label to move to RTD.`
            : `Real Delhivery AWB #${res.awb} generated for Order ${order.id}. Download Shipping Label to move to RTD.`,
          'success'
        );
      } else {
        showToast(res.message || `Could not generate Delhivery AWB for Order ${order.id}.`, 'error');
      }
    } finally {
      setGeneratingAwbOrderId(null);
    }
  };

  // Download actual scannable shipping label (ONLY after successful download does Confirmed -> RTD trigger)
  const handleDownloadShippingLabel = async (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    if (!hasRealDelhiveryAwb(order)) {
      showToast(
        `Order ${order.id} does not have a real Delhivery AWB yet. Click "Generate Real AWB" first.`,
        'error'
      );
      return;
    }

    setDownloadingLabelOrderId(order.id);
    try {
      const res = await downloadShippingLabelForOrder(order.id);
      if (res.success) {
        showToast(res.message, 'success');
      } else {
        showToast(res.message, 'error');
      }
    } finally {
      setDownloadingLabelOrderId(null);
    }
  };

  // Live 48-hour COD confirmation countdown helper
  const getCodCountdownInfo = (order: Order): { text: string; isUrgent: boolean; isExpired: boolean } => {
    const createdMs = new Date(order.createdAt).getTime();
    const deadlineMs = order.confirmationDeadlineAt
      ? new Date(order.confirmationDeadlineAt).getTime()
      : Number.isFinite(createdMs)
      ? createdMs + 48 * 60 * 60 * 1000
      : nowTick + 48 * 60 * 60 * 1000;
    const remainingMs = deadlineMs - nowTick;
    if (remainingMs <= 0) {
      return { text: '48h Deadline Reached • Auto-cancelling', isUrgent: true, isExpired: true };
    }
    const totalMinutes = Math.floor(remainingMs / 60000);
    const hours = Math.floor(totalMinutes / 60);
    const mins = totalMinutes % 60;
    return {
      text: `${hours} ${hours === 1 ? 'Hour' : 'Hours'} ${mins} ${mins === 1 ? 'Minute' : 'Minutes'} Remaining`,
      isUrgent: hours < 6,
      isExpired: false,
    };
  };

  // Format Prepaid 8:00 AM IST scheduled auto-confirm date
  const formatPrepaidAutoConfirmTime = (order: Order): string => {
    const iso = order.autoConfirmScheduledAt;
    if (iso) {
      try {
        const d = new Date(iso);
        return (
          d.toLocaleString('en-IN', {
            timeZone: 'Asia/Kolkata',
            day: 'numeric',
            month: 'short',
            hour: 'numeric',
            minute: '2-digit',
            hour12: true,
          }) + ' IST'
        );
      } catch {
        // fallback below
      }
    }
    return 'Next 8:00 AM IST';
  };

  const getCancellationCategoryLabel = (cat?: Order['cancellationCategory']): string => {
    switch (cat) {
      case 'customer_requested':
        return 'Customer Requested';
      case 'customer_replied_no':
        return 'Customer Replied NO';
      case 'timeout_48h':
        return '48-Hour Timeout';
      case 'payment_failure':
        return 'Payment Failure';
      case 'admin_cancelled':
        return 'Admin Cancellation';
      case 'other':
        return 'Other';
      default:
        return 'Cancelled';
    }
  };

  // 1-Click Atomic Generate Shipping Label & Move to RTD (Confirmed -> RTD only on success)
  const handleGenerateLabelAndMoveToRtd = async (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setGeneratingLabelOrderId(order.id);
    try {
      const res = await generateShippingLabelAndMoveToRtd(order.id);
      if (res.success) {
        showToast(res.message, 'success');
        // Immediately trigger downloadable shipping label for convenience
        await downloadBatchShippingLabels([order.id]);
      } else {
        showToast(res.message, 'error');
      }
    } finally {
      setGeneratingLabelOrderId(null);
    }
  };

  // Bulk Generate Shipping Labels (Failure-isolated: only successful labels move to RTD)
  const handleBulkGenerateLabels = async (orderIds: string[]) => {
    if (!orderIds || orderIds.length === 0) return;
    setIsBulkGeneratingLabels(true);
    try {
      const res = await generateShippingLabelsBulk(orderIds);
      if (res.success) {
        showToast(res.message, res.failedCount > 0 ? 'info' : 'success');
        const succeededIds = (res.results || [])
          .filter((r) => r.success)
          .map((r) => r.orderId);
        if (succeededIds.length > 0) {
          await downloadBatchShippingLabels(succeededIds);
        }
        clearSelection();
      } else {
        showToast(res.message, 'error');
      }
    } finally {
      setIsBulkGeneratingLabels(false);
    }
  };

  // Batch Download Selected or All Labels (Combined printable multi-page 4x6 batch)
  const handleDownloadBatchLabels = async (orderIds: string[]) => {
    if (!orderIds || orderIds.length === 0) return;
    setIsBulkDownloadingLabels(true);
    try {
      const res = await downloadBatchShippingLabels(orderIds);
      showToast(res.message, res.success ? 'success' : 'error');
    } finally {
      setIsBulkDownloadingLabels(false);
    }
  };

  // Bulk Atomic Manual Confirmation (Upcoming -> Confirmed)
  const handleBulkConfirmSelected = async (orderIds: string[]) => {
    if (!orderIds || orderIds.length === 0) return;
    setIsBulkConfirming(true);
    try {
      const res = await confirmOrdersBulk(orderIds, 'Bulk confirmed from Admin OMS', 'Phone Call');
      showToast(res.message, res.success ? 'success' : 'error');
      if (res.confirmedCount > 0 || res.alreadyConfirmedCount > 0) {
        clearSelection();
      }
    } finally {
      setIsBulkConfirming(false);
    }
  };

  // RTD Packing & Dispatch Status Updates
  const handleToggleRtdPacking = async (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const nextPacking = order.packingStatus === 'Packed' ? 'Unpacked' : 'Packed';
    setUpdatingRtdOrderId(order.id);
    try {
      const res = await updateOrderRtdStatus(order.id, { packingStatus: nextPacking });
      showToast(res.message, res.success ? 'success' : 'error');
    } finally {
      setUpdatingRtdOrderId(null);
    }
  };

  const handleUpdateRtdDispatch = async (
    order: Order,
    dispatchStatus: 'Awaiting Pickup Scan' | 'Pickup Scheduled' | 'Handed Over',
    e?: React.ChangeEvent<HTMLSelectElement>
  ) => {
    if (e) e.stopPropagation();
    setUpdatingRtdOrderId(order.id);
    try {
      const res = await updateOrderRtdStatus(order.id, { dispatchStatus });
      showToast(res.message, res.success ? 'success' : 'error');
    } finally {
      setUpdatingRtdOrderId(null);
    }
  };

  // On-demand Server Lifecycle Sync (8 AM IST Prepaid Auto-Confirm + 48h COD Auto-Cancel)
  const handleRunLifecycleSync = async () => {
    setIsRunningLifecycleSync(true);
    try {
      const res = await runOrderLifecycleSync();
      showToast(res.message, res.success ? 'success' : 'error');
    } finally {
      setIsRunningLifecycleSync(false);
    }
  };

  // On-demand Server Courier Tracking Sync (RTD -> In Transit -> Completed)
  const handleRunCourierTrackingSync = async () => {
    setIsRunningTrackingSync(true);
    try {
      const res = await runCourierTrackingSync();
      showToast(res.message, res.success ? 'success' : 'error');
    } finally {
      setIsRunningTrackingSync(false);
    }
  };

  // Bulk Download Shipping Labels (Transitions ONLY Confirmed orders whose labels actually downloaded cleanly)
  const handleBulkDownloadShippingLabels = async (orderIds: string[]) => {
    if (!orderIds || orderIds.length === 0) return;
    const selectedOrders = orders.filter((o) => orderIds.includes(o.id));
    const eligible = selectedOrders.filter((o) => hasRealDelhiveryAwb(o));
    const skippedCount = selectedOrders.length - eligible.length;

    if (eligible.length === 0) {
      showToast(
        'None of the selected orders have a real Delhivery AWB yet. Click "Generate Selected Labels" first.',
        'error'
      );
      return;
    }

    setIsBulkDownloadingLabels(true);
    try {
      const res = await downloadBatchShippingLabels(eligible.map((o) => o.id));
      if (res.success) {
        const suffix = skippedCount > 0 ? ` (${skippedCount} skipped without AWB)` : '';
        showToast(`${res.message}${suffix}`, 'success');
      } else {
        showToast(res.message, 'error');
      }
    } finally {
      setIsBulkDownloadingLabels(false);
    }
  };

  // Bulk Cancel Execution
  const handleExecuteBulkCancel = () => {
    if (selectedOrderIds.length === 0) return;
    const result = bulkCancelOrders(selectedOrderIds, 'Admin bulk cancelled');
    showToast(`${result.successCount} order(s) moved to Cancelled`, 'info');
    setIsBulkModalOpen(false);
    clearSelection();
  };

  // Single Order Move from Upcoming -> Confirmed (Customer Replies YES -> auto-creates real Delhivery AWB)
  const handleCustomerSaidYes = (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    confirmCustomerOrder(order.id, 'WhatsApp Reply');
    showToast(`Order ${order.id} confirmed! Generating real Delhivery AWB (stays Confirmed until label is generated).`);
  };

  // Hybrid Confirmation Filter Counts
  const confirmationFilterCounts = useMemo(() => {
    let allUpcoming = 0;
    let waitingYes = 0;
    let waFailed = 0;
    let manualFollowUp = 0;
    let manuallyConfirmed = 0;
    let whatsappConfirmed = 0;
    let autoPrepaidConfirmed = 0;

    orders.forEach((order) => {
      const cat = mapOrderToPrimaryStatus(order);
      const isConfirmedOrd =
        order.customerConfirmed === true ||
        cat === 'Confirmed' ||
        cat === 'RTD' ||
        cat === 'In Transit' ||
        cat === 'Completed';
      const isWaFailed = order.whatsappStatus === 'Failed' || order.whatsappDeliveryStatus === 'failed';
      const isAutoPrepaid = isConfirmedOrd && order.confirmationMethod === 'Auto-8AM-Prepaid';
      const isManualConfirmed =
        isConfirmedOrd &&
        !isAutoPrepaid &&
        (order.confirmationMethod === 'Manual' ||
          String(order.codVerifiedBy || '').toLowerCase().includes('manual') ||
          String(order.codVerifiedBy || '').toLowerCase().includes('phone') ||
          String(order.codVerifiedBy || '').toLowerCase().includes('admin'));
      const isWhatsAppConfirmed = isConfirmedOrd && !isManualConfirmed && !isAutoPrepaid;

      if (cat === 'Upcoming') {
        allUpcoming++;
        if (order.needsManualFollowUp || isWaFailed) {
          manualFollowUp++;
        } else if (order.paymentMode !== 'Prepaid') {
          waitingYes++;
        }
      }
      if (isWaFailed) waFailed++;
      if (isManualConfirmed) manuallyConfirmed++;
      if (isWhatsAppConfirmed) whatsappConfirmed++;
      if (isAutoPrepaid) autoPrepaidConfirmed++;
    });

    return {
      allUpcoming,
      waitingYes,
      waFailed,
      manualFollowUp,
      manuallyConfirmed,
      whatsappConfirmed,
      autoPrepaidConfirmed,
    };
  }, [orders]);

  // Toggle WhatsApp Automation ON/OFF (Never blocks checkout, DB, manual confirm, or Delhivery)
  const handleToggleWhatsAppAutomation = () => {
    const nextEnabled = !isWaAutomationOn;
    updateWhatsAppSettings({ enabled: nextEnabled });
    showToast(
      nextEnabled
        ? 'WhatsApp Automation turned ON. New orders will send automatic confirmation; old historical orders will NOT be resent.'
        : 'WhatsApp Automation turned OFF. Checkout, order saving, manual confirmation, and Delhivery shipping remain 100% active.',
      'info'
    );
    setTimeout(() => {
      void fetchWhatsAppHealth(true);
    }, 350);
  };

  // Open Dedicated Manual Order Confirmation Modal
  const openManualConfirmModal = (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setManualConfirmOrder(order);
    setManualConfirmChecked(false);
    setManualConfirmSource('Phone Call');
    setManualConfirmNote('');
  };

  const handleSubmitManualConfirm = async () => {
    if (!manualConfirmOrder || !manualConfirmChecked) return;
    setIsSubmittingManualConfirm(true);
    try {
      const res = await confirmOrderManually(
        manualConfirmOrder.id,
        manualConfirmNote,
        manualConfirmSource
      );
      if (res.success) {
        showToast(res.message, 'success');
        setManualConfirmOrder(null);
        setManualConfirmChecked(false);
        setManualConfirmNote('');
      } else {
        showToast(res.message, 'error');
      }
    } finally {
      setIsSubmittingManualConfirm(false);
    }
  };

  // Single Atomic Cancel Modal Handler
  const openSingleCancelModal = (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setSingleCancelOrder(order);
    setSingleCancelCategory('admin_cancelled');
    setSingleCancelReason('Cancelled by admin');
  };

  const handleSubmitSingleCancel = async () => {
    if (!singleCancelOrder) return;
    setIsSubmittingSingleCancel(true);
    try {
      const res = await cancelOrderAtomically(
        singleCancelOrder.id,
        singleCancelReason,
        singleCancelCategory
      );
      if (res.success) {
        showToast(res.message, 'info');
        setSingleCancelOrder(null);
      } else {
        showToast(res.message, 'error');
      }
    } finally {
      setIsSubmittingSingleCancel(false);
    }
  };

  // Retry WhatsApp Confirmation
  const handleRetryWhatsApp = async (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setRetryingWaOrderId(order.id);
    try {
      const res = await retryOrderWhatsApp(order.id);
      showToast(res.message, res.success ? 'success' : 'error');
    } finally {
      setRetryingWaOrderId(null);
    }
  };

  // Mark / Unmark for Manual Follow-up
  const handleToggleFollowUp = async (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    setTogglingFollowUpOrderId(order.id);
    try {
      const nextFlagged = !order.needsManualFollowUp;
      const res = await markOrderForFollowUp(
        order.id,
        nextFlagged,
        nextFlagged ? 'Marked for manual follow-up by admin' : ''
      );
      showToast(res.message, res.success ? 'info' : 'error');
    } finally {
      setTogglingFollowUpOrderId(null);
    }
  };

  // Helper to format WhatsApp delivery status cleanly
  const getWhatsAppDisplayStatus = (order: Order): { label: string; cls: string } => {
    const rawWs = order.whatsappStatus;
    const rawDel = order.whatsappDeliveryStatus;
    if (rawWs === 'Failed' || rawDel === 'failed') {
      return { label: 'Failed', cls: 'bg-rose-50 text-rose-700 border-rose-200' };
    }
    if (rawDel === 'read') {
      return { label: 'Read', cls: 'bg-sky-50 text-sky-700 border-sky-200' };
    }
    if (rawDel === 'delivered') {
      return { label: 'Delivered', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' };
    }
    if (rawWs === 'Scheduled' || rawDel === 'scheduled' || (order.scheduledConfirmationTime && !order.confirmationSentAt)) {
      return { label: 'Scheduled', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' };
    }
    if (rawWs === 'Sent' || rawDel === 'sent' || rawWs === 'Confirmed' || order.confirmationSentAt) {
      return { label: 'Sent', cls: 'bg-slate-100 text-slate-700 border-slate-200' };
    }
    return { label: 'Pending', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
  };

  const getOrderAwb = (order?: Order | null): string | undefined => {
    const awb = getOrderAwbNumber(order);
    return awb || undefined;
  };

  // Verify if Delhivery Delivery Partner has scanned the parcel barcode in portal
  const handleVerifyDelhiveryPickup = async (order: Order, e?: React.MouseEvent) => {
    if (e) e.stopPropagation();
    const awb = getOrderAwb(order);
    if (!awb) {
      showToast(`Order #${order.id} ke liye AWB number nahi mila. Pehle shipping waybill generate karein.`, 'error');
      return;
    }

    setVerifyingAwb(awb);
    try {
      const res = await fetch(`/api/delhivery/track/${encodeURIComponent(awb)}`);
      const data = await res.json();
      if (data.isPickedUp || data.status === 'In Transit' || data.status === 'Shipped' || data.status === 'Dispatched') {
        updateOrderStatus(order.id, 'In Transit');
        showToast(`✅ Delhivery Scan Verified! Delivery partner ne parcel scan kar liya (AWB #${awb}). Order In Transit me move ho gaya.`);
      } else {
        showToast(`⏳ Delhivery Portal: AWB #${awb} abhi "${data.status || 'Manifested'}" hai. Delivery partner ne scan nahi maara.`);
      }
    } catch {
      showToast(`Delhivery portal se connect karne me dikkat aayi (AWB #${awb}).`, 'error');
    } finally {
      setVerifyingAwb(null);
    }
  };

  // Bulk Verify Delhivery scans for multiple orders
  const handleBulkCheckDelhiveryScans = async (orderIds: string[]) => {
    if (orderIds.length === 0) return;
    setIsSyncingAllScans(true);
    let movedCount = 0;
    try {
      for (const id of orderIds) {
        const ord = orders.find((o) => o.id === id);
        const awb = getOrderAwb(ord);
        if (!awb) continue;
        try {
          const res = await fetch(`/api/delhivery/track/${encodeURIComponent(awb)}`);
          const data = await res.json();
          if (data.isPickedUp || data.status === 'In Transit' || data.status === 'Shipped' || data.status === 'Dispatched') {
            updateOrderStatus(id, 'In Transit');
            movedCount++;
          }
        } catch {
          // ignore individual fetch errors
        }
      }

      if (movedCount > 0) {
        showToast(`✅ ${movedCount} orders ke Delhivery pickup scans verify ho gaye! Sabhi In Transit me shift ho gaye.`);
        clearSelection();
      } else {
        showToast('Delhivery Portal Status: Delivery partner ne abhi tak kisi bhi parcel ka pickup scan nahi maara. Sabhi RTD me hain.');
      }
    } finally {
      setIsSyncingAllScans(false);
    }
  };

  // Format Helpers
  const formatDateTime = (isoString?: string) => {
    if (!isoString) return 'Just now';
    try {
      const date = new Date(isoString);
      return date.toLocaleString('en-IN', {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      });
    } catch {
      return isoString;
    }
  };

  const getCleanCustomerPhone = (order: Order) => {
    const raw = order.customer?.phone || order.customer?.mobile || '';
    return raw.replace(/[^0-9]/g, '');
  };

  const isCourierView = activeStatus === 'RTD' || activeStatus === 'In Transit';
  const activeFilterCount = selectedFilters.length + (dateFilter !== 'ALL' ? 1 : 0);

  const FILTER_LABELS: Record<string, string> = {
    COD: 'COD',
    Prepaid: 'Prepaid',
    WHATSAPP_CONFIRMED: 'WhatsApp Confirmed',
    WA_FAILED: 'WhatsApp Failed',
    WAITING_CONFIRMATION: 'Waiting for Confirmation',
    MANUALLY_CONFIRMED: 'Manually Confirmed',
    AUTO_CONFIRMED: 'Auto-confirmed',
    PAYMENT_VERIFIED: 'Payment Verified',
    PAYMENT_PENDING: 'Payment Pending',
    ...Object.fromEntries(
      FINALIZED_CANCELLATION_REASONS.map((r) => [`CANCEL_REASON::${r}`, `Reason: ${r}`])
    ),
  };

  const renderSectionRowActions = (order: Order, orderCat: PrimaryOrderStatus) => {
    const isWaFailed =
      order.whatsappStatus === 'Failed' || order.whatsappDeliveryStatus === 'failed';
    const awb = getOrderAwb(order);
    const isPacked = order.packingStatus === 'Packed';
    const canRestoreCancelled =
      orderCat === 'Cancelled' &&
      !order.rtoInfo?.isRto &&
      order.paymentStatus !== 'Refunded';

    if (orderCat === 'Upcoming') {
      return (
        <>
          <button
            type="button"
            onClick={(e) => openManualConfirmModal(order, e)}
            title="Confirm order manually after customer verification"
            className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
          >
            <Check className="w-3 h-3" />
            <span>Confirm Manually</span>
          </button>
          <button
            type="button"
            onClick={(e) => void handleToggleFollowUp(order, e)}
            disabled={togglingFollowUpOrderId === order.id}
            title={order.needsManualFollowUp ? 'Remove Hold status' : 'Put order on hold for manual follow-up'}
            className={`px-2 py-1 rounded-md border text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1 disabled:opacity-50 ${
              order.needsManualFollowUp
                ? 'bg-amber-50 text-amber-800 border-amber-300'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            <PauseCircle className="w-3 h-3" />
            <span>{order.needsManualFollowUp ? 'On Hold' : 'Hold'}</span>
          </button>
          {isWaFailed && (
            <button
              type="button"
              onClick={(e) => void handleRetryWhatsApp(order, e)}
              disabled={retryingWaOrderId === order.id}
              title="Retry sending WhatsApp confirmation"
              className="p-1 bg-white hover:bg-slate-50 text-slate-600 border border-slate-200 rounded-md transition cursor-pointer disabled:opacity-50"
            >
              {retryingWaOrderId === order.id ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <RotateCcw className="w-3.5 h-3.5" />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={(e) => openSingleCancelModal(order, e)}
            title="Cancel order and restore inventory"
            className="px-2 py-1 bg-white hover:bg-rose-50 text-rose-600 border border-slate-200 hover:border-rose-200 rounded-md text-[11px] font-medium transition cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => setSelectedOrderForDetails(order)}
            title="View order details"
            className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md border border-slate-200 transition cursor-pointer"
          >
            <Eye className="w-3.5 h-3.5" />
          </button>
        </>
      );
    }

    if (orderCat === 'Confirmed') {
      return (
        <>
          <button
            type="button"
            onClick={(e) => void handleGenerateLabelAndMoveToRtd(order, e)}
            disabled={
              generatingLabelOrderId === order.id ||
              downloadingLabelOrderId === order.id ||
              order.delhiveryShipmentStatus === 'creating'
            }
            title="Generate shipping label & AWB and move to RTD upon success"
            className="px-2.5 py-1 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
          >
            {generatingLabelOrderId === order.id ||
            order.delhiveryShipmentStatus === 'creating' ? (
              <Loader2 className="w-3 h-3 animate-spin" />
            ) : (
              <Tag className="w-3 h-3" />
            )}
            <span>
              {generatingLabelOrderId === order.id
                ? 'Generating...'
                : hasRealDelhiveryAwb(order)
                ? 'Download Label → RTD'
                : 'Generate Shipping Label'}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setSelectedOrderForDetails(order)}
            title="View order details"
            className="p-1 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-md border border-slate-200 transition cursor-pointer"
          >
            <Eye className="w-3.5 h-3.5" />
          </button>
        </>
      );
    }

    if (orderCat === 'RTD') {
      return (
        <>
          {hasRealDelhiveryAwb(order) && (
            <button
              type="button"
              onClick={(e) => void handleDownloadShippingLabel(order, e)}
              disabled={downloadingLabelOrderId === order.id}
              title="Print / Download shipping label"
              className="px-2 py-1 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1 disabled:opacity-50"
            >
              {downloadingLabelOrderId === order.id ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Printer className="w-3 h-3 text-slate-500" />
              )}
              <span>Print Label</span>
            </button>
          )}
          <button
            type="button"
            onClick={(e) => void handleToggleRtdPacking(order, e)}
            disabled={updatingRtdOrderId === order.id}
            title={isPacked ? 'Unmark packed' : 'Mark parcel as packed'}
            className={`px-2 py-1 rounded-md border text-[11px] font-medium transition cursor-pointer disabled:opacity-50 ${
              isPacked
                ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {isPacked ? 'Packed' : 'Mark Packed'}
          </button>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void handleUpdateRtdDispatch(order, 'Handed Over');
            }}
            disabled={updatingRtdOrderId === order.id}
            title="Mark parcel as handed over to courier (moves to In Transit)"
            className="px-2 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-[11px] font-medium transition cursor-pointer disabled:opacity-50"
          >
            Mark Handed Over
          </button>
        </>
      );
    }

    if (orderCat === 'In Transit') {
      return (
        <>
          {awb ? (
            <a
              href={`https://www.delhivery.com/track/package/${encodeURIComponent(awb)}`}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="px-2.5 py-1 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-md text-[11px] font-medium transition inline-flex items-center gap-1"
            >
              <span>Track Shipment</span>
              <ExternalLink className="w-3 h-3 text-slate-400" />
            </a>
          ) : (
            <button
              type="button"
              onClick={() => setSelectedOrderForDetails(order)}
              className="px-2.5 py-1 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-md text-[11px] font-medium transition cursor-pointer"
            >
              Track Shipment
            </button>
          )}
          <button
            type="button"
            onClick={(e) => void handleVerifyDelhiveryPickup(order, e)}
            disabled={verifyingAwb === awb || !awb}
            title="Refresh live courier tracking from Delhivery"
            className="px-2 py-1 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1 disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 text-slate-500 ${verifyingAwb === awb ? 'animate-spin' : ''}`} />
            <span>Refresh Tracking</span>
          </button>
        </>
      );
    }

    if (orderCat === 'Completed') {
      return (
        <>
          <button
            type="button"
            onClick={() => setSelectedOrderForDetails(order)}
            className="px-2.5 py-1 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
          >
            <Eye className="w-3 h-3 text-slate-500" />
            <span>View Order</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setSelectedOrderForPrint(order);
              setSelectedBulkOrdersForPrint(null);
              setPrintModalTab('invoice');
            }}
            className="px-2.5 py-1 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
          >
            <FileText className="w-3 h-3 text-slate-500" />
            <span>Download Invoice</span>
          </button>
        </>
      );
    }

    // Cancelled
    return (
      <>
        <button
          type="button"
          onClick={() => setSelectedOrderForDetails(order)}
          className="px-2.5 py-1 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-md text-[11px] font-medium transition cursor-pointer"
        >
          View Reason
        </button>
        {canRestoreCancelled && (
          <button
            type="button"
            onClick={(e) => openManualConfirmModal(order, e)}
            title="Restore and confirm this cancelled order after customer verification"
            className="px-2.5 py-1 bg-white hover:bg-blue-50 text-blue-700 border border-blue-200 rounded-md text-[11px] font-medium transition cursor-pointer inline-flex items-center gap-1"
          >
            <RotateCcw className="w-3 h-3" />
            <span>Restore Order</span>
          </button>
        )}
      </>
    );
  };

  return (
    <div className="space-y-4">
      {/* Click-outside backdrop for open toolbar menus */}
      {openMenu && (
        <div
          className="fixed inset-0 z-30"
          onClick={() => setOpenMenu(null)}
          aria-hidden="true"
        />
      )}

      {/* 1. CLEAN MINIMAL HEADER + COMPACT WHATSAPP STATUS INDICATOR */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-slate-900 tracking-tight">Orders</h1>
          <p className="text-xs text-slate-500 mt-0.5">Manage and process all your orders.</p>
        </div>

        {/* Compact Two-State WhatsApp Indicator */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleToggleWhatsAppAutomation}
            title="Toggle automatic WhatsApp confirmation ON or OFF. Turning OFF never affects checkout, database, manual confirmation, or Delhivery."
            className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs text-slate-700 transition cursor-pointer"
          >
            <span className="text-slate-500">WhatsApp Automation:</span>
            <span
              className={`font-semibold ${
                isWaAutomationOn ? 'text-emerald-700' : 'text-slate-500'
              }`}
            >
              {isWaAutomationOn ? 'ON' : 'OFF'}
            </span>
          </button>

          <div
            title={waHealth?.message || 'Meta WhatsApp Cloud API live status'}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs ${
              waHealth?.status === 'Connected'
                ? 'bg-white border-slate-200 text-slate-700'
                : waHealth?.status === 'Authentication Error'
                ? 'bg-rose-50/70 border-rose-200 text-rose-800'
                : 'bg-amber-50/70 border-amber-200 text-amber-900'
            }`}
          >
            {waHealth?.status === 'Connected' ? (
              <Wifi className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            ) : waHealth?.status === 'Authentication Error' ? (
              <ShieldAlert className="w-3.5 h-3.5 text-rose-600 shrink-0" />
            ) : (
              <WifiOff className="w-3.5 h-3.5 text-amber-600 shrink-0" />
            )}
            <span className="text-slate-500">WhatsApp API:</span>
            <span className="font-semibold">
              {waHealthLoading && !waHealth
                ? 'Checking...'
                : waHealth?.status === 'Connected'
                ? 'Connected'
                : waHealth?.status || 'Error'}
            </span>
            <button
              type="button"
              onClick={() => void fetchWhatsAppHealth(true)}
              disabled={waHealthLoading}
              title="Refresh live Meta WhatsApp API connection check"
              className="p-0.5 rounded hover:bg-black/5 cursor-pointer disabled:opacity-50 ml-0.5"
            >
              <RefreshCw className={`w-3 h-3 ${waHealthLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>
      </div>

      {/* COMPACT SINGLE-LINE WHATSAPP WARNING (Only shown when API error / Automation OFF / Failed sends exist) */}
      {((isWaAutomationOn && waHealth && waHealth.status !== 'Connected') ||
        !isWaAutomationOn ||
        confirmationFilterCounts.waFailed > 0) && (
        <div
          className={`rounded-lg border px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 text-xs ${
            waHealth?.status === 'Authentication Error' || confirmationFilterCounts.waFailed > 0
              ? 'bg-rose-50/60 border-rose-200/80 text-rose-900'
              : 'bg-amber-50/60 border-amber-200/80 text-amber-900'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 text-rose-600" />
            <span className="truncate">
              {!isWaAutomationOn
                ? 'WhatsApp Automation is OFF. Checkout, order saving, and manual confirmation remain active.'
                : waHealth && waHealth.status !== 'Connected'
                ? `WhatsApp API ${waHealth.status} — manual confirmation and order processing remain fully operational.`
                : `${confirmationFilterCounts.waFailed} order(s) have failed WhatsApp delivery — use Confirm Manually or Retry WA.`}
            </span>
          </div>
          {confirmationFilterCounts.waFailed > 0 && (
            <button
              type="button"
              onClick={() => {
                setActiveStatus('Upcoming');
                setSelectedFilters(['WA_FAILED']);
                clearSelection();
              }}
              className="text-[11px] font-semibold text-rose-700 hover:text-rose-900 underline underline-offset-2 cursor-pointer shrink-0"
            >
              View Failed ({confirmationFilterCounts.waFailed})
            </button>
          )}
        </div>
      )}

      {/* 2. SIX COMPACT CLICKABLE SUMMARY CARDS (2 ROWS × 3 COLUMNS) */}
      <div className="space-y-2.5">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {(
            [
              {
                key: 'ALL' as PrimaryOrderStatus,
                label: 'Total Orders',
                count: statusCounts.ALL,
                icon: Layers,
                iconBg: 'bg-slate-100 text-slate-700',
              },
              {
                key: 'Upcoming' as PrimaryOrderStatus,
                label: 'Upcoming',
                count: statusCounts.Upcoming,
                icon: Clock,
                iconBg: 'bg-amber-50 text-amber-700',
              },
              {
                key: 'Confirmed' as PrimaryOrderStatus,
                label: 'Confirmed',
                count: statusCounts.Confirmed,
                icon: CheckCircle2,
                iconBg: 'bg-emerald-50 text-emerald-700',
              },
              {
                key: 'RTD' as PrimaryOrderStatus,
                label: 'RTD',
                count: statusCounts.RTD,
                icon: Package,
                iconBg: 'bg-indigo-50 text-indigo-700',
              },
              {
                key: 'In Transit' as PrimaryOrderStatus,
                label: 'In Transit',
                count: statusCounts['In Transit'],
                icon: Truck,
                iconBg: 'bg-sky-50 text-sky-700',
              },
              {
                key: 'Completed' as PrimaryOrderStatus,
                label: 'Completed',
                count: statusCounts.Completed,
                icon: CheckSquare,
                iconBg: 'bg-emerald-50 text-emerald-700',
              },
            ]
          ).map((card) => {
            const isActive = activeStatus === card.key;
            const Icon = card.icon;
            return (
              <button
                key={card.key}
                type="button"
                onClick={() => {
                  setActiveStatus(card.key);
                  setSearchScope('SECTION');
                  clearSelection();
                }}
                className={`text-left px-4 py-3.5 rounded-xl border transition cursor-pointer flex items-center justify-between gap-3 ${
                  isActive
                    ? 'border-blue-500 bg-blue-50/50 ring-1 ring-blue-500/20'
                    : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70'
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div
                    className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                      isActive ? 'bg-blue-100/80 text-blue-700' : card.iconBg
                    }`}
                  >
                    <Icon className="w-4 h-4" />
                  </div>
                  <div className="min-w-0">
                    <div
                      className={`text-xs font-medium truncate ${
                        isActive ? 'text-blue-900' : 'text-slate-500'
                      }`}
                    >
                      {card.label}
                    </div>
                    <div className="text-xl font-semibold text-slate-900 tabular-nums leading-tight mt-0.5">
                      {card.count}
                    </div>
                  </div>
                </div>
                <ChevronRight
                  className={`w-4 h-4 shrink-0 transition ${
                    isActive ? 'text-blue-600' : 'text-slate-300'
                  }`}
                />
              </button>
            );
          })}
        </div>

        {/* 3. COMPACT HORIZONTAL CANCELLED ORDERS INDICATOR */}
        <button
          type="button"
          onClick={() => {
            setActiveStatus('Cancelled');
            setSearchScope('SECTION');
            clearSelection();
          }}
          className={`w-full flex items-center justify-between px-4 py-2.5 rounded-lg border transition cursor-pointer ${
            activeStatus === 'Cancelled'
              ? 'border-blue-500 bg-blue-50/50 ring-1 ring-blue-500/20'
              : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/70'
          }`}
        >
          <div className="flex items-center gap-2.5">
            <XCircle
              className={`w-4 h-4 shrink-0 ${
                activeStatus === 'Cancelled' ? 'text-blue-600' : 'text-rose-500'
              }`}
            />
            <span
              className={`text-xs font-medium ${
                activeStatus === 'Cancelled' ? 'text-blue-900' : 'text-slate-700'
              }`}
            >
              Cancelled Orders
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-slate-900 tabular-nums">
              {statusCounts.Cancelled}
            </span>
            <ChevronRight
              className={`w-4 h-4 ${
                activeStatus === 'Cancelled' ? 'text-blue-600' : 'text-slate-400'
              }`}
            />
          </div>
        </button>
      </div>

      {/* TOAST NOTIFICATION */}
      {toast && (
        <div
          className={`px-4 py-2.5 rounded-lg border text-xs font-medium flex items-center justify-between transition-all ${
            toast.type === 'success'
              ? 'bg-emerald-50 text-emerald-900 border-emerald-200'
              : toast.type === 'error'
              ? 'bg-rose-50 text-rose-900 border-rose-200'
              : 'bg-slate-900 text-white border-slate-900'
          }`}
        >
          <div className="flex items-center gap-2">
            {toast.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
            )}
            <span>{toast.message}</span>
          </div>
          <button
            type="button"
            onClick={() => setToast(null)}
            className="p-0.5 hover:opacity-75 cursor-pointer ml-4"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 4. UNIFIED ORDERS WORKSPACE CARD: Section Heading + Search & 4 Controls + Clean Table + Pagination */}
      <div className="bg-white rounded-xl border border-slate-200 overflow-visible">
        {/* Section Heading & Section-Specific Controls */}
        <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-baseline gap-2.5 flex-wrap">
            <h2 className="text-sm font-semibold text-slate-900">{activeSectionTitle}</h2>
            <span className="text-xs text-slate-500 tabular-nums">
              {filteredOrders.length} {filteredOrders.length === 1 ? 'order' : 'orders'}
            </span>
            {activeStatus === 'Upcoming' && (
              <span className="text-[11px] text-slate-400 hidden xl:inline">
                • COD 48h mandatory confirmation • Prepaid auto-confirms 8:00 AM IST
              </span>
            )}
          </div>

          {/* Section-Specific Action Buttons (Only shown when relevant to active section) */}
          <div className="flex flex-wrap items-center gap-2">
            {activeStatus === 'Upcoming' && (
              <>
                {selectedOrderIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleBulkConfirmSelected(selectedOrderIds)}
                    disabled={isBulkConfirming}
                    className="px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white rounded-lg text-xs font-medium transition inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {isBulkConfirming ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Check className="w-3.5 h-3.5" />
                    )}
                    <span>Confirm Selected ({selectedOrderIds.length})</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void handleRunLifecycleSync()}
                  disabled={isRunningLifecycleSync}
                  title="Run 8:00 AM IST Prepaid auto-confirm & 48h COD auto-cancellation sync"
                  className="px-2.5 py-1.5 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-lg text-xs font-medium transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 text-slate-500 ${isRunningLifecycleSync ? 'animate-spin' : ''}`} />
                  <span>Run Auto-Sync</span>
                </button>
              </>
            )}

            {activeStatus === 'Confirmed' && (
              <>
                <button
                  type="button"
                  onClick={toggleSelectAll}
                  disabled={filteredOrders.length === 0}
                  className="px-2.5 py-1.5 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-lg text-xs font-medium transition cursor-pointer disabled:opacity-40"
                >
                  {isAllSelected ? 'Deselect All' : 'Select All'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleBulkGenerateLabels(selectedOrderIds)}
                  disabled={selectedOrderIds.length === 0 || isBulkGeneratingLabels}
                  className="px-2.5 py-1.5 bg-blue-600 hover:bg-blue-700 disabled:opacity-45 text-white rounded-lg text-xs font-medium transition inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {isBulkGeneratingLabels ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Tag className="w-3.5 h-3.5" />
                  )}
                  <span>Generate Selected Labels ({selectedOrderIds.length})</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleBulkDownloadShippingLabels(selectedOrderIds)}
                  disabled={selectedOrderIds.length === 0 || isBulkDownloadingLabels}
                  className="px-2.5 py-1.5 bg-white hover:bg-slate-50 disabled:opacity-45 text-slate-700 border border-slate-200 rounded-lg text-xs font-medium transition inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-slate-500" />
                  <span>Download Selected Labels</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const withAwb = filteredOrders.filter((o) => hasRealDelhiveryAwb(o)).map((o) => o.id);
                    if (withAwb.length === 0) {
                      showToast(
                        'No Confirmed orders have a generated AWB yet. Select orders and click Generate Selected Labels first.',
                        'info'
                      );
                      return;
                    }
                    void handleDownloadBatchLabels(withAwb);
                  }}
                  disabled={filteredOrders.length === 0 || isBulkDownloadingLabels}
                  className="px-2.5 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-45 text-white rounded-lg text-xs font-medium transition inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Download All Labels</span>
                </button>
              </>
            )}

            {activeStatus === 'RTD' && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    const rtdIds = filteredOrders.filter((o) => hasRealDelhiveryAwb(o)).map((o) => o.id);
                    if (rtdIds.length === 0) {
                      showToast('No RTD orders with printable AWB found.', 'info');
                      return;
                    }
                    void handleDownloadBatchLabels(rtdIds);
                  }}
                  disabled={filteredOrders.length === 0 || isBulkDownloadingLabels}
                  className="px-2.5 py-1.5 bg-slate-900 hover:bg-slate-800 disabled:opacity-45 text-white rounded-lg text-xs font-medium transition inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download All RTD Labels</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleRunCourierTrackingSync()}
                  disabled={isRunningTrackingSync || filteredOrders.length === 0}
                  className="px-2.5 py-1.5 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-lg text-xs font-medium transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 text-slate-500 ${isRunningTrackingSync ? 'animate-spin' : ''}`} />
                  <span>Sync Courier Scans</span>
                </button>
              </>
            )}

            {activeStatus === 'In Transit' && (
              <button
                type="button"
                onClick={() => void handleRunCourierTrackingSync()}
                disabled={isRunningTrackingSync}
                className="px-2.5 py-1.5 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-lg text-xs font-medium transition inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 text-slate-500 ${isRunningTrackingSync ? 'animate-spin' : ''}`} />
                <span>Refresh Tracking</span>
              </button>
            )}
          </div>
        </div>

        {/* Unified Search Bar + Exactly 4 Main Controls (Filters, Date, Sort, Export) */}
        <div className="px-4 sm:px-5 py-3 border-b border-slate-100 flex flex-col md:flex-row items-stretch md:items-center justify-between gap-2.5 bg-slate-50/40">
          {/* Search Input */}
          <div className="relative flex-1 max-w-md flex items-center gap-1.5">
            <div className="relative flex-1">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search Order ID, Customer Name, Phone, Product Name..."
                className="w-full pl-9 pr-8 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 p-0.5 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            {activeStatus !== 'ALL' && searchQuery.trim() && (
              <button
                type="button"
                onClick={() => setSearchScope((prev) => (prev === 'SECTION' ? 'ALL' : 'SECTION'))}
                title="Toggle search between current section and all orders"
                className={`px-2.5 py-2 rounded-lg border text-[11px] font-medium whitespace-nowrap transition cursor-pointer ${
                  searchScope === 'ALL'
                    ? 'bg-blue-50 border-blue-300 text-blue-700'
                    : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {searchScope === 'ALL' ? 'Searching All' : `In ${activeStatus}`}
              </button>
            )}
          </div>

          {/* Exactly 4 Main Controls: 1. Filters, 2. Date, 3. Sort, 4. Export */}
          <div className="flex flex-wrap items-center gap-2 relative z-40">
            {/* 1. Filters */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'filters' ? null : 'filters'))}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-medium transition cursor-pointer ${
                  selectedFilters.length > 0 || openMenu === 'filters'
                    ? 'bg-blue-50/70 border-blue-500 text-blue-700'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <SlidersHorizontal className="w-3.5 h-3.5" />
                <span>Filters</span>
                {selectedFilters.length > 0 && (
                  <span className="px-1.5 py-0.2 rounded bg-blue-600 text-white text-[10px] font-semibold tabular-nums">
                    {selectedFilters.length}
                  </span>
                )}
                <ChevronDown className="w-3.5 h-3.5 opacity-60" />
              </button>

              {openMenu === 'filters' && (
                <div className="absolute right-0 mt-1.5 w-72 bg-white rounded-xl border border-slate-200 shadow-lg p-3.5 z-50 space-y-3">
                  <div className="flex items-center justify-between pb-2 border-b border-slate-100">
                    <span className="text-xs font-semibold text-slate-900">Filter Orders</span>
                    {selectedFilters.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedFilters([])}
                        className="text-[11px] font-medium text-blue-600 hover:text-blue-800 cursor-pointer"
                      >
                        Reset
                      </button>
                    )}
                  </div>

                  {/* Payment Mode Group */}
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                      Payment Mode
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {[
                        { key: 'COD', label: 'COD' },
                        { key: 'Prepaid', label: 'Prepaid' },
                      ].map((opt) => (
                        <label
                          key={opt.key}
                          className="flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-slate-50 text-xs text-slate-700 cursor-pointer select-none"
                        >
                          <input
                            type="checkbox"
                            checked={selectedFilters.includes(opt.key)}
                            onChange={() => toggleFilterOption(opt.key)}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          />
                          <span>{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  {/* Confirmation & WhatsApp Status Group */}
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                      Confirmation &amp; WhatsApp
                    </div>
                    <div className="space-y-1">
                      {[
                        { key: 'WAITING_CONFIRMATION', label: 'Waiting for Confirmation' },
                        { key: 'WHATSAPP_CONFIRMED', label: 'WhatsApp Confirmed' },
                        { key: 'WA_FAILED', label: 'WhatsApp Failed' },
                        { key: 'MANUALLY_CONFIRMED', label: 'Manually Confirmed' },
                        { key: 'AUTO_CONFIRMED', label: 'Auto-confirmed' },
                      ].map((opt) => (
                        <label
                          key={opt.key}
                          className="flex items-center gap-2 px-2 py-1 rounded-md hover:bg-slate-50 text-xs text-slate-700 cursor-pointer select-none"
                        >
                          <input
                            type="checkbox"
                            checked={selectedFilters.includes(opt.key)}
                            onChange={() => toggleFilterOption(opt.key)}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          />
                          <span>{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  {/* Payment Verification Group */}
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                      Payment Verification
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      {[
                        { key: 'PAYMENT_VERIFIED', label: 'Payment Verified' },
                        { key: 'PAYMENT_PENDING', label: 'Payment Pending' },
                      ].map((opt) => (
                        <label
                          key={opt.key}
                          className="flex items-center gap-2 px-2 py-1.5 rounded-md hover:bg-slate-50 text-xs text-slate-700 cursor-pointer select-none"
                        >
                          <input
                            type="checkbox"
                            checked={selectedFilters.includes(opt.key)}
                            onChange={() => toggleFilterOption(opt.key)}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                          />
                          <span>{opt.label}</span>
                        </label>
                      ))}
                    </div>
                  </div>

                  {/* Cancellation Reason Group (7 Finalized Reasons) */}
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-400 mb-1.5">
                      Cancellation Reason
                    </div>
                    <div className="space-y-1 max-h-40 overflow-y-auto pr-1">
                      {FINALIZED_CANCELLATION_REASONS.map((reason) => {
                        const filterKey = `CANCEL_REASON::${reason}`;
                        return (
                          <label
                            key={filterKey}
                            className="flex items-center gap-2 px-2 py-1 rounded-md hover:bg-slate-50 text-xs text-slate-700 cursor-pointer select-none"
                          >
                            <input
                              type="checkbox"
                              checked={selectedFilters.includes(filterKey)}
                              onChange={() => toggleFilterOption(filterKey)}
                              className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                            />
                            <span className="truncate">{reason}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <div className="pt-2 border-t border-slate-100 flex justify-end">
                    <button
                      type="button"
                      onClick={() => setOpenMenu(null)}
                      className="px-3 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-medium cursor-pointer"
                    >
                      Done
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* 2. Date */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'date' ? null : 'date'))}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-medium transition cursor-pointer ${
                  dateFilter !== 'ALL' || openMenu === 'date'
                    ? 'bg-blue-50/70 border-blue-500 text-blue-700'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Calendar className="w-3.5 h-3.5" />
                <span>{dateFilterLabel}</span>
                <ChevronDown className="w-3.5 h-3.5 opacity-60" />
              </button>

              {openMenu === 'date' && (
                <div className="absolute right-0 mt-1.5 w-64 bg-white rounded-xl border border-slate-200 shadow-lg p-2 z-50 space-y-1">
                  {(
                    [
                      { key: 'ALL', label: 'All Dates' },
                      { key: 'TODAY', label: 'Today' },
                      { key: 'YESTERDAY', label: 'Yesterday' },
                      { key: 'LAST_7_DAYS', label: 'Last 7 Days' },
                      { key: 'LAST_30_DAYS', label: 'Last 30 Days' },
                      { key: 'CUSTOM', label: 'Custom Date Range' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => {
                        setDateFilter(opt.key);
                        if (opt.key !== 'CUSTOM') setOpenMenu(null);
                      }}
                      className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between transition cursor-pointer ${
                        dateFilter === opt.key
                          ? 'bg-blue-50 text-blue-700 font-semibold'
                          : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <span>{opt.label}</span>
                      {dateFilter === opt.key && <Check className="w-3.5 h-3.5" />}
                    </button>
                  ))}

                  {dateFilter === 'CUSTOM' && (
                    <div className="pt-2 mt-1 border-t border-slate-100 px-1.5 space-y-2">
                      <div>
                        <label className="text-[10px] font-medium text-slate-500 block mb-1">From</label>
                        <input
                          type="date"
                          value={customDateFrom}
                          onChange={(e) => setCustomDateFrom(e.target.value)}
                          className="w-full px-2 py-1 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-500"
                        />
                      </div>
                      <div>
                        <label className="text-[10px] font-medium text-slate-500 block mb-1">To</label>
                        <input
                          type="date"
                          value={customDateTo}
                          onChange={(e) => setCustomDateTo(e.target.value)}
                          className="w-full px-2 py-1 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-500"
                        />
                      </div>
                      <button
                        type="button"
                        onClick={() => setOpenMenu(null)}
                        className="w-full py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-md text-xs font-medium cursor-pointer"
                      >
                        Apply Range
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* 3. Sort */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'sort' ? null : 'sort'))}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-medium transition cursor-pointer ${
                  sortBy !== 'NEWEST' || openMenu === 'sort'
                    ? 'bg-blue-50/70 border-blue-500 text-blue-700'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <ArrowUpDown className="w-3.5 h-3.5" />
                <span>{sortBy === 'NEWEST' ? 'Sort' : sortLabel}</span>
                <ChevronDown className="w-3.5 h-3.5 opacity-60" />
              </button>

              {openMenu === 'sort' && (
                <div className="absolute right-0 mt-1.5 w-52 bg-white rounded-xl border border-slate-200 shadow-lg p-1.5 z-50 space-y-0.5">
                  {(
                    [
                      { key: 'NEWEST', label: 'Newest First' },
                      { key: 'OLDEST', label: 'Oldest First' },
                      { key: 'AMOUNT_HIGH', label: 'Highest Order Amount' },
                      { key: 'AMOUNT_LOW', label: 'Lowest Order Amount' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.key}
                      type="button"
                      onClick={() => {
                        setSortBy(opt.key);
                        setOpenMenu(null);
                      }}
                      className={`w-full text-left px-2.5 py-1.5 rounded-lg text-xs flex items-center justify-between transition cursor-pointer ${
                        sortBy === opt.key
                          ? 'bg-blue-50 text-blue-700 font-semibold'
                          : 'text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <span>{opt.label}</span>
                      {sortBy === opt.key && <Check className="w-3.5 h-3.5" />}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* 4. Export */}
            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenMenu((m) => (m === 'export' ? null : 'export'))}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border text-xs font-medium transition cursor-pointer ${
                  openMenu === 'export'
                    ? 'bg-blue-50/70 border-blue-500 text-blue-700'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                <Download className="w-3.5 h-3.5" />
                <span>Export</span>
                <ChevronDown className="w-3.5 h-3.5 opacity-60" />
              </button>

              {openMenu === 'export' && (
                <div className="absolute right-0 mt-1.5 w-60 bg-white rounded-xl border border-slate-200 shadow-lg p-1.5 z-50 space-y-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      const ordersToExport =
                        selectedOrderIds.length > 0
                          ? orders.filter((o) => selectedOrderIds.includes(o.id))
                          : filteredOrders;
                      exportOrdersToCSV(ordersToExport);
                      showToast(`Exported ${ordersToExport.length} filtered order(s) to CSV.`);
                      logAdminActivity({
                        action: `Exported ${ordersToExport.length} filtered orders to CSV`,
                        type: 'manifest_download',
                        target: 'Orders CSV',
                      });
                      setOpenMenu(null);
                    }}
                    className="w-full text-left px-2.5 py-2 rounded-lg text-xs text-slate-700 hover:bg-slate-50 flex items-center justify-between cursor-pointer"
                  >
                    <span>
                      {selectedOrderIds.length > 0
                        ? `Export Selected CSV (${selectedOrderIds.length})`
                        : `Export Filtered Orders CSV`}
                    </span>
                    <span className="text-[11px] text-slate-400 tabular-nums">
                      {selectedOrderIds.length > 0 ? selectedOrderIds.length : filteredOrders.length}
                    </span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      exportOrdersToCSV(orders);
                      showToast(`Exported all ${orders.length} orders to CSV.`);
                      logAdminActivity({
                        action: `Exported all orders (${orders.length}) to CSV`,
                        type: 'manifest_download',
                        target: 'All Orders CSV',
                      });
                      setOpenMenu(null);
                    }}
                    className="w-full text-left px-2.5 py-2 rounded-lg text-xs text-slate-700 hover:bg-slate-50 flex items-center justify-between cursor-pointer"
                  >
                    <span>Export All Orders CSV</span>
                    <span className="text-[11px] text-slate-400 tabular-nums">{orders.length}</span>
                  </button>

                  <div className="border-t border-slate-100 my-1" />

                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null);
                      setIsDateExportModalOpen(true);
                    }}
                    className="w-full text-left px-2.5 py-2 rounded-lg text-xs text-slate-700 hover:bg-slate-50 flex items-center gap-2 cursor-pointer"
                  >
                    <Calendar className="w-3.5 h-3.5 text-slate-400" />
                    <span>Custom Date Range Export...</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Active Filters Summary Strip (Only shown when filters/date are active) */}
        {activeFilterCount > 0 && (
          <div className="px-4 sm:px-5 py-2 border-b border-slate-100 bg-blue-50/30 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-1.5 text-slate-600">
              <span className="text-[11px] font-medium text-slate-500">Active:</span>
              {selectedFilters.map((fKey) => (
                <button
                  key={fKey}
                  type="button"
                  onClick={() => toggleFilterOption(fKey)}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-slate-200 text-[11px] text-slate-700 hover:border-slate-300 cursor-pointer"
                >
                  <span>{FILTER_LABELS[fKey] || fKey}</span>
                  <X className="w-3 h-3 text-slate-400" />
                </button>
              ))}
              {dateFilter !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => {
                    setDateFilter('ALL');
                    setCustomDateFrom('');
                    setCustomDateTo('');
                  }}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-slate-200 text-[11px] text-slate-700 hover:border-slate-300 cursor-pointer"
                >
                  <span>Date: {dateFilterLabel}</span>
                  <X className="w-3 h-3 text-slate-400" />
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={clearAllFilters}
              className="text-[11px] font-medium text-blue-600 hover:text-blue-800 cursor-pointer"
            >
              Clear all
            </button>
          </div>
        )}

        {/* 5. CONTEXTUAL CLEAN DATA TABLE */}
        {filteredOrders.length === 0 ? (
          <div className="py-16 px-4 text-center">
            <div className="w-11 h-11 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center mx-auto mb-3">
              {activeStatus === 'Upcoming' ? (
                <Clock className="w-5 h-5" />
              ) : activeStatus === 'Confirmed' ? (
                <CheckCircle2 className="w-5 h-5" />
              ) : activeStatus === 'RTD' ? (
                <Package className="w-5 h-5" />
              ) : activeStatus === 'Cancelled' ? (
                <XCircle className="w-5 h-5" />
              ) : (
                <Truck className="w-5 h-5" />
              )}
            </div>
            <h3 className="text-sm font-semibold text-slate-800">
              {searchQuery || activeFilterCount > 0
                ? 'No matching orders found'
                : `No orders in ${activeSectionTitle}`}
            </h3>
            <p className="text-xs text-slate-500 max-w-sm mx-auto mt-1">
              {searchQuery || activeFilterCount > 0
                ? 'Try clearing your search or active filters to see more orders.'
                : 'Orders will appear here automatically as they enter this stage.'}
            </p>
            {(searchQuery || activeFilterCount > 0) && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="mt-3 px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 rounded-lg text-xs font-medium text-slate-700 cursor-pointer"
              >
                Reset Search &amp; Filters
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                {isCourierView ? (
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-medium text-slate-500 uppercase tracking-wider">
                    <th className="py-2.5 px-3.5 w-10 text-center">
                      <input
                        type="checkbox"
                        checked={isAllSelected}
                        onChange={toggleSelectAll}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer w-4 h-4"
                        title="Select all matching orders"
                      />
                    </th>
                    <th className="py-2.5 px-3.5">Order ID</th>
                    <th className="py-2.5 px-3.5">Customer</th>
                    <th className="py-2.5 px-3.5">AWB Number</th>
                    <th className="py-2.5 px-3.5">Courier Name</th>
                    <th className="py-2.5 px-3.5">Shipping Label</th>
                    <th className="py-2.5 px-3.5">Shipment Status</th>
                    <th className="py-2.5 px-3.5 text-right">Action</th>
                  </tr>
                ) : (
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-medium text-slate-500 uppercase tracking-wider">
                    <th className="py-2.5 px-3.5 w-10 text-center">
                      <input
                        type="checkbox"
                        checked={isAllSelected}
                        onChange={toggleSelectAll}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer w-4 h-4"
                        title="Select all matching orders"
                      />
                    </th>
                    <th className="py-2.5 px-3.5">Order ID</th>
                    <th className="py-2.5 px-3.5">Customer Name</th>
                    <th className="py-2.5 px-3.5">Phone Number</th>
                    <th className="py-2.5 px-3.5">Order Date</th>
                    <th className="py-2.5 px-3.5">Payment Mode</th>
                    <th className="py-2.5 px-3.5 text-right">Order Amount</th>
                    <th className="py-2.5 px-3.5">
                      {activeStatus === 'Cancelled'
                        ? 'Cancel Category'
                        : activeStatus === 'Completed'
                        ? 'Delivery Status'
                        : activeStatus === 'ALL'
                        ? 'Stage & WA'
                        : 'WhatsApp Status'}
                    </th>
                    <th className="py-2.5 px-3.5">
                      {activeStatus === 'Cancelled' ? 'Cancellation Reason' : 'Confirmation Type'}
                    </th>
                    <th className="py-2.5 px-3.5 text-right">Action</th>
                  </tr>
                )}
              </thead>

              <tbody className="divide-y divide-slate-100 text-xs">
                {paginatedOrders.map((order) => {
                  const isSelected = selectedOrderIds.includes(order.id);
                  const customerName = order.customer?.name || 'Guest Customer';
                  const customerPhone = order.customer?.phone || order.customer?.mobile || '—';
                  const firstItem = order.items?.[0];
                  const itemCount =
                    order.items?.reduce((acc, i) => acc + (i.quantity || 1), 0) || 1;
                  const orderCat = mapOrderToPrimaryStatus(order);
                  const awb = getOrderAwb(order);
                  const waBadge = getWhatsAppDisplayStatus(order);

                  const isPrepaid = order.paymentMode === 'Prepaid';
                  const isPaymentVerified =
                    isPrepaid && (order.paymentVerified === true || order.paymentStatus === 'Paid');
                  const isWaFailed =
                    order.whatsappStatus === 'Failed' || order.whatsappDeliveryStatus === 'failed';
                  const isAutoPrepaidConf = order.confirmationMethod === 'Auto-8AM-Prepaid';
                  const isManualConf =
                    !isAutoPrepaidConf &&
                    (order.confirmationMethod === 'Manual' ||
                      String(order.codVerifiedBy || '').toLowerCase().includes('manual') ||
                      String(order.codVerifiedBy || '').toLowerCase().includes('phone') ||
                      String(order.codVerifiedBy || '').toLowerCase().includes('admin'));

                  if (isCourierView) {
                    const isPacked = order.packingStatus === 'Packed';
                    const dispatchVal = order.dispatchStatus || 'Awaiting Pickup Scan';
                    const trackingSub = order.trackingSubStatus || 'In Transit';

                    return (
                      <tr
                        key={order.id}
                        onClick={() => setSelectedOrderForDetails(order)}
                        className={`hover:bg-slate-50/80 transition cursor-pointer ${
                          isSelected ? 'bg-blue-50/40' : 'bg-white'
                        }`}
                      >
                        <td className="py-3 px-3.5 text-center" onClick={(e) => e.stopPropagation()}>
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleSelectOrder(order.id)}
                            className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer w-4 h-4"
                          />
                        </td>

                        <td className="py-3 px-3.5 whitespace-nowrap">
                          <div className="font-semibold text-slate-900 tabular-nums">{order.id}</div>
                          <div className="text-[11px] text-slate-400 tabular-nums mt-0.5">
                            {formatDateTime(order.createdAt)}
                          </div>
                        </td>

                        <td className="py-3 px-3.5 max-w-[180px]">
                          <div className="font-medium text-slate-900 truncate">{customerName}</div>
                          <div className="text-[11px] text-slate-500 tabular-nums mt-0.5">
                            {customerPhone}
                          </div>
                        </td>

                        <td className="py-3 px-3.5 whitespace-nowrap font-mono text-[11px] font-medium text-slate-800 tabular-nums">
                          {awb || <span className="text-slate-400 font-sans">Pending</span>}
                        </td>

                        <td className="py-3 px-3.5 whitespace-nowrap text-slate-700">
                          {order.selected_courier_name || 'Delhivery'}
                        </td>

                        <td className="py-3 px-3.5 whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                          {hasRealDelhiveryAwb(order) ? (
                            <button
                              type="button"
                              onClick={(e) => void handleDownloadShippingLabel(order, e)}
                              disabled={downloadingLabelOrderId === order.id}
                              className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 hover:text-blue-800 cursor-pointer disabled:opacity-50"
                            >
                              {downloadingLabelOrderId === order.id ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Download className="w-3 h-3" />
                              )}
                              <span>Ready (4×6 PDF)</span>
                            </button>
                          ) : (
                            <span className="text-[11px] text-slate-400">Not generated</span>
                          )}
                        </td>

                        <td className="py-3 px-3.5" onClick={(e) => { if (orderCat === 'RTD') e.stopPropagation(); }}>
                          {orderCat === 'RTD' ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className={`text-[11px] font-medium ${
                                  isPacked ? 'text-emerald-700' : 'text-amber-700'
                                }`}
                              >
                                {isPacked ? 'Packed' : 'Unpacked'}
                              </span>
                              <span className="text-slate-300">•</span>
                              <select
                                value={dispatchVal}
                                disabled={updatingRtdOrderId === order.id}
                                onChange={(e) =>
                                  void handleUpdateRtdDispatch(
                                    order,
                                    e.target.value as
                                      | 'Awaiting Pickup Scan'
                                      | 'Pickup Scheduled'
                                      | 'Handed Over',
                                    e
                                  )
                                }
                                className="px-2 py-0.5 bg-white border border-slate-200 rounded-md text-[11px] text-slate-700 focus:outline-none focus:border-blue-500 cursor-pointer"
                              >
                                <option value="Awaiting Pickup Scan">Awaiting Pickup Scan</option>
                                <option value="Pickup Scheduled">Pickup Scheduled</option>
                                <option value="Handed Over">Handed Over</option>
                              </select>
                            </div>
                          ) : (
                            <div className="space-y-0.5">
                              <div
                                className={`text-[11px] font-semibold ${
                                  trackingSub === 'Out for Delivery'
                                    ? 'text-emerald-700'
                                    : trackingSub === 'Delivery Attempted' ||
                                      trackingSub === 'RTO' ||
                                      trackingSub === 'Lost / Damaged'
                                    ? 'text-rose-700'
                                    : 'text-sky-700'
                                }`}
                              >
                                {trackingSub}
                              </div>
                              {order.lastTrackingSyncAt && (
                                <div className="text-[10px] text-slate-400 tabular-nums">
                                  Synced {formatDateTime(order.lastTrackingSyncAt)}
                                </div>
                              )}
                              {order.ndrInfo?.hasNdr && (
                                <div className="text-[10px] text-amber-700 font-medium">
                                  NDR: {order.ndrInfo.reason}
                                </div>
                              )}
                            </div>
                          )}
                        </td>

                        <td
                          className="py-3 px-3.5 text-right whitespace-nowrap"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex items-center justify-end gap-1.5">
                            {renderSectionRowActions(order, orderCat)}
                          </div>
                        </td>
                      </tr>
                    );
                  }

                  // Standard Table Row (All, Upcoming, Confirmed, Completed, Cancelled)
                  const codCountdown =
                    orderCat === 'Upcoming' && !isPrepaid ? getCodCountdownInfo(order) : null;

                  return (
                    <tr
                      key={order.id}
                      onClick={() => setSelectedOrderForDetails(order)}
                      className={`hover:bg-slate-50/80 transition cursor-pointer ${
                        isSelected ? 'bg-blue-50/40' : 'bg-white'
                      }`}
                    >
                      {/* Checkbox */}
                      <td className="py-3 px-3.5 text-center" onClick={(e) => e.stopPropagation()}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleSelectOrder(order.id)}
                          className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer w-4 h-4"
                        />
                      </td>

                      {/* Order ID */}
                      <td className="py-3 px-3.5 whitespace-nowrap">
                        <div className="font-semibold text-slate-900 tabular-nums">{order.id}</div>
                        {firstItem && (
                          <div className="text-[11px] text-slate-400 truncate max-w-[145px] mt-0.5">
                            {firstItem.name}
                            {itemCount > 1 ? ` +${itemCount - 1}` : ''}
                          </div>
                        )}
                      </td>

                      {/* Customer Name */}
                      <td className="py-3 px-3.5 max-w-[165px]">
                        <div className="font-medium text-slate-900 truncate">{customerName}</div>
                        {order.customer?.city && (
                          <div className="text-[11px] text-slate-400 truncate mt-0.5">
                            {order.customer.city}
                          </div>
                        )}
                      </td>

                      {/* Phone Number */}
                      <td className="py-3 px-3.5 whitespace-nowrap text-slate-700 tabular-nums">
                        <span className="select-all">{customerPhone}</span>
                      </td>

                      {/* Order Date */}
                      <td className="py-3 px-3.5 whitespace-nowrap text-slate-500 tabular-nums">
                        {formatDateTime(order.createdAt)}
                      </td>

                      {/* Payment Mode */}
                      <td className="py-3 px-3.5 whitespace-nowrap">
                        <div
                          className={`text-xs font-semibold ${
                            isPrepaid ? 'text-emerald-700' : 'text-amber-700'
                          }`}
                        >
                          {isPrepaid ? 'Prepaid' : 'COD'}
                        </div>
                        {isPrepaid && (
                          <div
                            className={`text-[10px] ${
                              isPaymentVerified ? 'text-slate-500' : 'text-rose-600 font-medium'
                            }`}
                          >
                            {isPaymentVerified ? 'Verified' : 'Unverified'}
                          </div>
                        )}
                      </td>

                      {/* Order Amount */}
                      <td className="py-3 px-3.5 whitespace-nowrap text-right font-semibold text-slate-900 tabular-nums">
                        ₹{(order.total || 0).toLocaleString('en-IN')}
                      </td>

                      {/* WhatsApp Status / Stage / Delivery / Cancel Category */}
                      <td className="py-3 px-3.5 whitespace-nowrap">
                        {activeStatus === 'Cancelled' ? (
                          <div className="space-y-0.5">
                            <div className="text-xs font-medium text-rose-700">
                              {order.rtoInfo?.isRto
                                ? 'RTO'
                                : getCancellationCategoryLabel(order.cancellationCategory)}
                            </div>
                            {(order.inventoryRestored || order.firestoreInventoryRestored) && (
                              <div className="text-[10px] text-slate-400">Stock restored</div>
                            )}
                          </div>
                        ) : activeStatus === 'Completed' ? (
                          <div className="space-y-0.5">
                            <div className="text-xs font-medium text-emerald-700">Delivered</div>
                            {awb && (
                              <div className="text-[10px] font-mono text-slate-400 tabular-nums">
                                {awb}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="space-y-0.5">
                            {activeStatus === 'ALL' && (
                              <div className="text-[11px] font-semibold text-slate-800">
                                {orderCat}
                              </div>
                            )}
                            {isPrepaid && orderCat === 'Upcoming' ? (
                              <div
                                className={`text-[11px] font-medium ${
                                  isPaymentVerified ? 'text-emerald-700' : 'text-rose-600'
                                }`}
                              >
                                {isPaymentVerified ? 'Payment Verified' : 'Payment Pending'}
                              </div>
                            ) : (
                              <div
                                className={`text-[11px] font-medium ${
                                  waBadge.label === 'Failed'
                                    ? 'text-rose-600'
                                    : waBadge.label === 'Delivered' || waBadge.label === 'Read'
                                    ? 'text-emerald-700'
                                    : waBadge.label === 'Pending'
                                    ? 'text-amber-700'
                                    : 'text-slate-600'
                                }`}
                              >
                                WA: {waBadge.label}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* Confirmation Type / Countdown / Cancellation Reason */}
                      <td className="py-3 px-3.5 max-w-[215px]">
                        {orderCat === 'Cancelled' ? (
                          <div
                            title={order.cancellationReason || order.rtoInfo?.reason || 'Cancelled'}
                            className="text-[11px] text-slate-600 truncate"
                          >
                            {order.rtoInfo?.isRto
                              ? order.rtoInfo.reason
                              : order.cancellationReason || 'Cancelled'}
                          </div>
                        ) : orderCat === 'Upcoming' ? (
                          isPrepaid ? (
                            isPaymentVerified ? (
                              <div className="space-y-0.5">
                                <div className="text-[11px] font-medium text-indigo-700">
                                  Auto-Confirm (8 AM IST)
                                </div>
                                <div className="text-[10px] text-slate-500 tabular-nums">
                                  {formatPrepaidAutoConfirmTime(order)}
                                </div>
                              </div>
                            ) : (
                              <div className="text-[11px] font-medium text-rose-600">
                                Held • Payment Unverified
                              </div>
                            )
                          ) : (
                            <div className="space-y-0.5">
                              {codCountdown && (
                                <div
                                  className={`text-[11px] font-medium tabular-nums ${
                                    codCountdown.isUrgent ? 'text-rose-600' : 'text-amber-700'
                                  }`}
                                >
                                  {codCountdown.text}
                                </div>
                              )}
                              <div className="text-[10px] text-slate-500">
                                {order.needsManualFollowUp
                                  ? 'On Hold • Manual Follow-up'
                                  : isWaFailed
                                  ? 'Manual Confirmation Needed'
                                  : 'Awaiting Confirmation'}
                              </div>
                            </div>
                          )
                        ) : (
                          <div className="space-y-0.5">
                            <div className="text-[11px] font-medium text-slate-800">
                              {isAutoPrepaidConf
                                ? 'Auto-confirmed (8 AM)'
                                : isManualConf
                                ? `Manual (${order.confirmationSource || 'Admin'})`
                                : 'WhatsApp Confirmed'}
                            </div>
                            {orderCat === 'Confirmed' && (
                              <div className="text-[10px] text-slate-500 truncate">
                                {hasRealDelhiveryAwb(order)
                                  ? `AWB: ${getOrderAwbNumber(order)}`
                                  : order.delhiveryShipmentStatus === 'failed'
                                  ? `Label failed: ${order.delhiveryShipmentError || 'Retry'}`
                                  : 'Ready for Shipping Label'}
                              </div>
                            )}
                          </div>
                        )}
                      </td>

                      {/* Strict Section-Specific Actions */}
                      <td
                        className="py-3 px-3.5 text-right whitespace-nowrap"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <div className="flex items-center justify-end gap-1.5">
                          {renderSectionRowActions(order, orderCat)}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {/* CLEAN PAGINATION FOOTER */}
        {filteredOrders.length > 0 && (
          <div className="px-4 sm:px-5 py-3 border-t border-slate-100 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs text-slate-500">
            <div className="tabular-nums">
              Showing{' '}
              <span className="font-medium text-slate-800">
                {(safeCurrentPage - 1) * PAGE_SIZE + 1}
              </span>
              –
              <span className="font-medium text-slate-800">
                {Math.min(safeCurrentPage * PAGE_SIZE, filteredOrders.length)}
              </span>{' '}
              of <span className="font-medium text-slate-800">{filteredOrders.length}</span> orders
            </div>

            {totalPages > 1 && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                  disabled={safeCurrentPage <= 1}
                  className="px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 disabled:opacity-40 cursor-pointer inline-flex items-center gap-1"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Previous</span>
                </button>
                <span className="px-2.5 py-1 text-xs font-medium text-slate-700 tabular-nums">
                  Page {safeCurrentPage} of {totalPages}
                </span>
                <button
                  type="button"
                  onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                  disabled={safeCurrentPage >= totalPages}
                  className="px-2.5 py-1 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 disabled:opacity-40 cursor-pointer inline-flex items-center gap-1"
                >
                  <span>Next</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 6. STICKY BULK-ACTION BAR (Shows only when 1+ orders selected) */}
      {selectedOrderIds.length > 0 && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 bg-slate-900 text-white px-4 sm:px-5 py-2.5 sm:py-3 rounded-2xl shadow-2xl flex flex-wrap items-center gap-2 sm:gap-3 z-40 border border-slate-800 animate-in fade-in slide-in-from-bottom-3 duration-200 max-w-[95vw]">
          <div className="flex items-center gap-2 text-xs font-semibold shrink-0 tabular-nums">
            <span>{selectedOrderIds.length} Selected</span>
          </div>

          <div className="h-4 w-px bg-slate-700 shrink-0" />

          {/* Quick Bulk Status Update Dropdown */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setIsBulkStatusMenuOpen(!isBulkStatusMenuOpen)}
              className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-white font-semibold text-xs rounded-lg transition cursor-pointer flex items-center gap-1.5 border border-slate-700 shadow-xs"
            >
              <span>Update Status</span>
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            </button>

            {isBulkStatusMenuOpen && (
              <div className="absolute bottom-full mb-2 left-0 w-60 bg-white rounded-xl shadow-2xl border border-slate-200 p-1.5 z-50 text-slate-800 text-xs space-y-0.5 animate-in fade-in zoom-in-95 duration-100">
                <div className="px-2.5 py-1 text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                  Bulk Status Change
                </div>
                <button
                  type="button"
                  disabled={isBulkConfirming}
                  onClick={() => {
                    setIsBulkStatusMenuOpen(false);
                    void handleBulkConfirmSelected(selectedOrderIds);
                  }}
                  className="w-full text-left px-2.5 py-1.5 hover:bg-emerald-50 text-slate-800 hover:text-emerald-900 rounded-lg flex items-center gap-2 cursor-pointer transition font-medium disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Confirm Selected (Atomic)</span>
                </button>
                <button
                  type="button"
                  disabled={isBulkGeneratingLabels}
                  onClick={() => {
                    setIsBulkStatusMenuOpen(false);
                    void handleBulkGenerateLabels(selectedOrderIds);
                  }}
                  className="w-full text-left px-2.5 py-1.5 hover:bg-blue-50 text-slate-800 hover:text-blue-900 rounded-lg flex items-center gap-2 cursor-pointer transition font-medium disabled:opacity-50"
                >
                  <Download className="w-3.5 h-3.5 text-blue-600" />
                  <span>Generate Labels → Move to RTD</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    selectedOrderIds.forEach((id) => updateOrderStatus(id, 'In Transit'));
                    showToast(`✓ Marked ${selectedOrderIds.length} orders as Shipped / In Transit!`);
                    clearSelection();
                    setIsBulkStatusMenuOpen(false);
                  }}
                  className="w-full text-left px-2.5 py-1.5 hover:bg-indigo-50 text-slate-800 hover:text-indigo-900 rounded-lg flex items-center gap-2 cursor-pointer transition font-medium"
                >
                  <Truck className="w-3.5 h-3.5 text-indigo-600" />
                  <span>Mark as Shipped / In Transit</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    selectedOrderIds.forEach((id) => updateOrderStatus(id, 'Delivered'));
                    showToast(`✓ Marked ${selectedOrderIds.length} orders as Delivered / Completed!`);
                    clearSelection();
                    setIsBulkStatusMenuOpen(false);
                  }}
                  className="w-full text-left px-2.5 py-1.5 hover:bg-emerald-50 text-slate-800 hover:text-emerald-900 rounded-lg flex items-center gap-2 cursor-pointer transition font-medium"
                >
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Mark as Completed / Delivered</span>
                </button>
                <div className="border-t border-slate-100 my-1" />
                <button
                  type="button"
                  onClick={() => {
                    setIsBulkStatusMenuOpen(false);
                    setBulkActionType('CANCEL');
                    setIsBulkModalOpen(true);
                  }}
                  className="w-full text-left px-2.5 py-1.5 hover:bg-rose-50 text-rose-700 rounded-lg flex items-center gap-2 cursor-pointer transition font-medium"
                >
                  <XCircle className="w-3.5 h-3.5 text-rose-600" />
                  <span>Cancel Selected Orders</span>
                </button>
              </div>
            )}
          </div>

          {/* Primary Context Bulk CTA */}
          {activeStatus === 'Upcoming' ? (
            <button
              type="button"
              disabled={isBulkConfirming}
              onClick={() => void handleBulkConfirmSelected(selectedOrderIds)}
              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-bold text-xs rounded-lg transition cursor-pointer flex items-center gap-1.5 shadow-xs"
            >
              {isBulkConfirming ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Check className="w-3.5 h-3.5" />}
              <span>{isBulkConfirming ? 'Confirming...' : `Confirm Selected (${selectedOrderIds.length})`}</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={isBulkGeneratingLabels || isBulkDownloadingLabels}
              onClick={() =>
                activeStatus === 'Confirmed'
                  ? void handleBulkGenerateLabels(selectedOrderIds)
                  : void handleBulkDownloadShippingLabels(selectedOrderIds)
              }
              className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-bold text-xs rounded-lg transition cursor-pointer flex items-center gap-1.5 shadow-xs"
            >
              {isBulkGeneratingLabels || isBulkDownloadingLabels ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Download className="w-3.5 h-3.5" />
              )}
              <span>
                {activeStatus === 'Confirmed'
                  ? isBulkGeneratingLabels
                    ? 'Generating Labels...'
                    : `Generate Labels → RTD (${selectedOrderIds.length})`
                  : isBulkDownloadingLabels
                  ? 'Downloading...'
                  : `Download Batch Labels (${selectedOrderIds.length})`}
              </span>
            </button>
          )}

          {/* Bulk 1-Click Print GST Invoices */}
          <button
            type="button"
            onClick={() => {
              const selectedOrders = orders.filter((o) => selectedOrderIds.includes(o.id));
              if (selectedOrders.length > 0) {
                setPrintModalTab('invoice');
                setSelectedBulkOrdersForPrint(selectedOrders);
                setSelectedOrderForPrint(null);
                logAdminActivity({
                  action: `Bulk printed ${selectedOrders.length} GST Invoices`,
                  type: 'label_print',
                  target: selectedOrderIds.join(', '),
                });
              }
            }}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 font-semibold text-xs rounded-lg transition cursor-pointer flex items-center gap-1.5 border border-slate-700"
            title="1-Click Print All Selected GST Tax Invoices"
          >
            <Printer className="w-3.5 h-3.5 text-slate-300" />
            <span>Invoices ({selectedOrderIds.length})</span>
          </button>

          {/* Export Selected to CSV */}
          <button
            type="button"
            onClick={() => {
              const ordersToExport = orders.filter((o) => selectedOrderIds.includes(o.id));
              exportOrdersToCSV(ordersToExport);
              showToast(`Exported ${ordersToExport.length} orders to CSV!`);
            }}
            className="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs rounded-lg transition cursor-pointer flex items-center gap-1 border border-slate-700"
            title="Export Selected Orders to CSV"
          >
            <Download className="w-3 h-3" />
            <span>CSV</span>
          </button>

          <button
            type="button"
            onClick={clearSelection}
            className="text-xs text-slate-400 hover:text-white underline cursor-pointer ml-1"
          >
            Deselect
          </button>
        </div>
      )}

      {/* 7. BULK CANCEL CONFIRMATION DIALOG */}
      {isBulkModalOpen && (
        <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 space-y-4 animate-in zoom-in-95 duration-150">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-slate-900">
                Cancel {selectedOrderIds.length} orders?
              </h3>
              <button
                type="button"
                onClick={() => setIsBulkModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 p-1"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-slate-600 leading-relaxed">
              These {selectedOrderIds.length} orders will be moved to Cancelled. Customer confirmation will be marked as expired/rejected.
            </p>

            <div className="p-3 bg-slate-50 rounded-lg border border-slate-100 max-h-36 overflow-y-auto space-y-1 text-xs">
              {selectedOrderIds.map((id) => (
                <div key={id} className="flex items-center justify-between text-slate-700">
                  <span className="font-semibold">{id}</span>
                  <span className="text-[10px] text-slate-400">Selected</span>
                </div>
              ))}
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setIsBulkModalOpen(false)}
                className="px-4 py-2 border border-slate-200 rounded-lg text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Keep Orders
              </button>
              <button
                type="button"
                onClick={handleExecuteBulkCancel}
                className="px-4 py-2 rounded-lg text-xs font-semibold text-white cursor-pointer shadow-xs bg-rose-600 hover:bg-rose-700"
              >
                Confirm Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 8. NEXROUTE-STYLE RIGHT-HAND ORDER DETAILS SIDE DRAWER */}
      {selectedOrderForDetails && (() => {
        const detailOrd = activeDetailOrder || selectedOrderForDetails;
        const detailCat = mapOrderToPrimaryStatus(detailOrd);
        const waBadge = getWhatsAppDisplayStatus(detailOrd);
        const isPrepaid = detailOrd.paymentMode === 'Prepaid';
        const isPaymentVerified =
          isPrepaid && (detailOrd.paymentVerified === true || detailOrd.paymentStatus === 'Paid');
        const codCountdown = !isPrepaid && detailCat === 'Upcoming' ? getCodCountdownInfo(detailOrd) : null;

        return (
          <div
            className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs flex justify-end z-50"
            onClick={() => setSelectedOrderForDetails(null)}
          >
            <div
              className="bg-white w-full max-w-xl h-full flex flex-col shadow-2xl border-l border-slate-200 overflow-hidden animate-in slide-in-from-right duration-200"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Drawer Header */}
              <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50/90 shrink-0">
                <div>
                  <div className="flex items-center gap-2.5">
                    <h3 className="text-base font-bold text-slate-900">Order {detailOrd.id}</h3>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase bg-slate-900 text-white">
                      {detailCat}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Placed on {formatDateTime(detailOrd.createdAt)}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedOrderForDetails(null)}
                  className="p-1.5 rounded-lg text-slate-400 hover:text-slate-800 hover:bg-slate-200/60 cursor-pointer"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              {/* Drawer Body */}
              <div className="flex-1 p-5 overflow-y-auto space-y-4 text-xs">
                {/* Customer & Address */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 p-3.5 bg-slate-50 rounded-xl border border-slate-100">
                  <div>
                    <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block mb-1">
                      Customer Information
                    </span>
                    <div className="font-semibold text-slate-900">{detailOrd.customer?.name}</div>
                    <div className="text-slate-600 mt-0.5 flex items-center gap-1">
                      <Phone className="w-3 h-3 text-slate-400" />
                      <span className="select-all">{detailOrd.customer?.phone || detailOrd.customer?.mobile}</span>
                    </div>
                    {detailOrd.customer?.email && (
                      <div className="text-slate-500 mt-0.5 truncate">{detailOrd.customer.email}</div>
                    )}
                  </div>

                  <div>
                    <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block mb-1">
                      Delivery Address
                    </span>
                    <div className="text-slate-700 leading-relaxed">
                      {detailOrd.customer?.house && `${detailOrd.customer.house}, `}
                      {detailOrd.customer?.address || detailOrd.customer?.street}
                      <br />
                      {detailOrd.customer?.city}, {detailOrd.customer?.state} -{' '}
                      <strong>{detailOrd.customer?.pincode}</strong>
                    </div>
                  </div>
                </div>

                {/* Products List */}
                <div>
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                      Order Items ({detailOrd.items?.length || 0})
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setPrintModalTab('packing');
                        setSelectedOrderForPrint(detailOrd);
                      }}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[10px] font-semibold transition cursor-pointer"
                    >
                      <Printer className="w-3 h-3" />
                      <span>Print Packing Label</span>
                    </button>
                  </div>
                  <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 overflow-hidden">
                    {detailOrd.items?.map((item, idx) => (
                      <div key={idx} className="p-3 flex items-start justify-between gap-3">
                        <div className="flex items-start gap-3 min-w-0">
                          {item.image && (
                            <img
                              src={item.image}
                              alt={item.name}
                              className="w-12 h-14 rounded object-cover border border-slate-200 shrink-0"
                            />
                          )}
                          <div className="min-w-0 space-y-1">
                            <div className="font-semibold text-slate-900 leading-snug">{item.name}</div>
                            <div className="text-[11px] text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                              {item.design && (
                                <span>
                                  Design: <span className="font-medium text-slate-900">{item.design}</span>
                                </span>
                              )}
                              {item.color && (
                                <span>
                                  Colour: <span className="font-medium text-slate-900">{item.color}</span>
                                </span>
                              )}
                              <span>
                                Size: <span className="font-semibold text-slate-900">{item.size || 'Free Size'}</span>
                              </span>
                              <span>
                                Qty: <span className="font-semibold text-slate-900">{item.quantity}</span>
                              </span>
                            </div>
                            <div className="flex items-center gap-1.5 pt-0.5">
                              {item.sku ? (
                                <>
                                  <span className="inline-flex items-center px-2 py-0.5 rounded bg-slate-100 border border-slate-300 font-mono text-[11px] font-bold text-slate-900 tracking-wide">
                                    SKU: {item.sku}
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      navigator.clipboard?.writeText(item.sku || '');
                                      showToast(`Copied SKU: ${item.sku}`);
                                    }}
                                    className="p-1 rounded hover:bg-slate-100 text-slate-500 hover:text-slate-900 transition cursor-pointer"
                                    title="Copy SKU"
                                  >
                                    <Copy className="w-3 h-3" />
                                  </button>
                                </>
                              ) : (
                                <span className="inline-flex items-center px-2 py-0.5 rounded bg-slate-50 border border-slate-200 text-[10px] font-medium text-slate-500">
                                  SKU: Not recorded (Historical order)
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                        <div className="text-right shrink-0 font-semibold text-slate-900">
                          ₹{((item.price || 0) * (item.quantity || 1)).toLocaleString('en-IN')}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Payment Verification & Breakdown */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-100 space-y-1.5">
                    <span className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider block">
                      Payment &amp; Verification
                    </span>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500">Mode:</span>
                      <span className="font-bold text-slate-900">{detailOrd.paymentMode || 'COD'}</span>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-500">Status:</span>
                      <span
                        className={`font-bold ${
                          detailOrd.paymentStatus === 'Paid' ? 'text-emerald-700' : 'text-amber-700'
                        }`}
                      >
                        {detailOrd.paymentStatus || 'Pending'}
                      </span>
                    </div>
                    {isPrepaid && (
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-slate-500">Server Verified:</span>
                        <span className={`font-bold ${isPaymentVerified ? 'text-emerald-700' : 'text-rose-700'}`}>
                          {isPaymentVerified ? 'Yes (Verified)' : 'Not Verified'}
                        </span>
                      </div>
                    )}
                    {detailOrd.paymentReferenceId && (
                      <div className="flex items-center justify-between text-[11px]">
                        <span className="text-slate-500">Ref ID:</span>
                        <span className="font-mono text-slate-700 truncate max-w-[140px]">
                          {detailOrd.paymentReferenceId}
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-100 space-y-1.5">
                    <div className="flex justify-between text-slate-500">
                      <span>Subtotal</span>
                      <span>₹{detailOrd.subtotal?.toLocaleString('en-IN') || 0}</span>
                    </div>
                    {detailOrd.discount > 0 && (
                      <div className="flex justify-between text-emerald-600">
                        <span>Coupon Discount</span>
                        <span>-₹{detailOrd.discount.toLocaleString('en-IN')}</span>
                      </div>
                    )}
                    {detailOrd.prepaidDiscount && detailOrd.prepaidDiscount > 0 && (
                      <div className="flex justify-between text-emerald-700 font-medium">
                        <span>Prepaid Instant OFF</span>
                        <span>-₹{detailOrd.prepaidDiscount.toLocaleString('en-IN')}</span>
                      </div>
                    )}
                    {detailOrd.codFeeApplied && detailOrd.codFeeApplied > 0 && (
                      <div className="flex justify-between text-amber-800">
                        <span>COD Fee</span>
                        <span>+₹{detailOrd.codFeeApplied.toLocaleString('en-IN')}</span>
                      </div>
                    )}
                    <div className="flex justify-between text-slate-500">
                      <span>Shipping</span>
                      <span>
                        {detailOrd.deliveryCharge === 0 ? 'FREE' : `₹${detailOrd.deliveryCharge}`}
                      </span>
                    </div>
                    <div className="pt-1.5 border-t border-slate-200 flex justify-between font-bold text-slate-900 text-sm">
                      <span>Total</span>
                      <span>₹{detailOrd.total.toLocaleString('en-IN')}</span>
                    </div>
                  </div>
                </div>

                {/* Order Confirmation & Automation Status */}
                <div className="p-3.5 bg-emerald-50/50 rounded-xl border border-emerald-100 space-y-1.5">
                  <span className="text-[10px] font-semibold text-emerald-800 uppercase tracking-wider block">
                    Confirmation &amp; Automation Status
                  </span>
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-600">Confirmation State:</span>
                    <span className="font-bold text-emerald-800">
                      {detailOrd.customerConfirmed
                        ? detailOrd.confirmationMethod === 'Auto-8AM-Prepaid'
                          ? 'Auto-Confirmed (8:00 AM IST Prepaid)'
                          : detailOrd.confirmationMethod === 'Manual'
                          ? `Manually Confirmed (${detailOrd.confirmationSource || 'Admin'})`
                          : 'WhatsApp Confirmed (YES)'
                        : isPrepaid
                        ? isPaymentVerified
                          ? `Scheduled: ${formatPrepaidAutoConfirmTime(detailOrd)}`
                          : 'Held — Payment Unverified'
                        : detailOrd.needsManualFollowUp
                        ? 'Manual Follow-up Required'
                        : 'Waiting for Customer Confirmation'}
                    </span>
                  </div>
                  {!isPrepaid && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-600">WhatsApp Delivery:</span>
                      <span className={`px-2 py-0.5 rounded border text-[10px] font-bold ${waBadge.cls}`}>
                        {waBadge.label}
                      </span>
                    </div>
                  )}
                  {codCountdown && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-600">48h Auto-Cancel Timer:</span>
                      <span className={`font-bold ${codCountdown.isUrgent ? 'text-rose-700' : 'text-amber-800'}`}>
                        {codCountdown.text}
                      </span>
                    </div>
                  )}
                  {detailOrd.confirmedByAdminName && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-600">Confirmed By Admin:</span>
                      <span className="font-medium text-slate-800">{detailOrd.confirmedByAdminName}</span>
                    </div>
                  )}
                  {detailOrd.customerConfirmedAt && (
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-600">Confirmed At:</span>
                      <span className="font-medium text-slate-800">
                        {formatDateTime(detailOrd.customerConfirmedAt)}
                      </span>
                    </div>
                  )}
                  {(detailOrd.whatsappError || detailOrd.manualFollowUpReason) && (
                    <div className="pt-1 text-[11px] text-rose-700 bg-rose-50/80 border border-rose-200 rounded-lg px-2.5 py-1.5">
                      <strong>Note:</strong> {detailOrd.whatsappError || detailOrd.manualFollowUpReason}
                    </div>
                  )}
                </div>

                {/* Delhivery Fulfillment, Packing & Tracking Info */}
                {(detailOrd.awb_number || detailCat === 'RTD' || detailCat === 'In Transit' || detailCat === 'Completed') && (
                  <div className="p-3.5 bg-indigo-50/50 rounded-xl border border-indigo-100 space-y-2">
                    <span className="text-[10px] font-semibold text-indigo-800 uppercase tracking-wider block">
                      Courier, Packing &amp; Dispatch Details
                    </span>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-600">AWB Tracking Number:</span>
                      <span className="font-mono font-bold text-indigo-900 select-all">
                        {detailOrd.awb_number || 'Not Generated Yet'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-slate-600">Courier Partner:</span>
                      <span className="font-medium text-slate-800">
                        {detailOrd.selected_courier_name || 'Delhivery Surface Logistics'}
                      </span>
                    </div>
                    {detailOrd.trackingSubStatus && (
                      <div className="flex items-center justify-between text-xs">
                        <span className="text-slate-600">Live Courier Status:</span>
                        <span className="font-bold text-sky-800">{detailOrd.trackingSubStatus}</span>
                      </div>
                    )}
                    {detailCat === 'RTD' && (
                      <div className="pt-1.5 border-t border-indigo-100 flex flex-wrap items-center justify-between gap-2">
                        <button
                          type="button"
                          disabled={updatingRtdOrderId === detailOrd.id}
                          onClick={() => void handleToggleRtdPacking(detailOrd)}
                          className={`px-2.5 py-1 rounded border text-[11px] font-bold cursor-pointer ${
                            detailOrd.packingStatus === 'Packed'
                              ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                              : 'bg-white text-amber-800 border-amber-300'
                          }`}
                        >
                          Packing: {detailOrd.packingStatus === 'Packed' ? '✓ Packed' : 'Unpacked'}
                        </button>
                        <select
                          value={detailOrd.dispatchStatus || 'Awaiting Pickup Scan'}
                          disabled={updatingRtdOrderId === detailOrd.id}
                          onChange={(e) =>
                            void handleUpdateRtdDispatch(
                              detailOrd,
                              e.target.value as 'Awaiting Pickup Scan' | 'Pickup Scheduled' | 'Handed Over',
                              e
                            )
                          }
                          className="px-2 py-1 bg-white border border-indigo-200 rounded text-[11px] font-semibold text-slate-800 cursor-pointer"
                        >
                          <option value="Awaiting Pickup Scan">Awaiting Pickup Scan</option>
                          <option value="Pickup Scheduled">Pickup Scheduled</option>
                          <option value="Handed Over">Handed Over → In Transit</option>
                        </select>
                      </div>
                    )}
                  </div>
                )}

                {/* Cancelled Context Details */}
                {detailCat === 'Cancelled' && (
                  <div className="p-3.5 bg-rose-50/80 rounded-xl border border-rose-200 space-y-1">
                    <span className="text-[10px] font-bold text-rose-800 uppercase tracking-wider block">
                      Cancellation Record • {getCancellationCategoryLabel(detailOrd.cancellationCategory)}
                    </span>
                    <div className="text-xs font-semibold text-rose-950">
                      {detailOrd.cancellationReason || 'Order cancelled.'}
                    </div>
                    <div className="text-[11px] text-rose-700 flex items-center gap-2 pt-0.5">
                      <span>Stock Sync: {detailOrd.inventoryRestored || detailOrd.firestoreInventoryRestored ? 'Restored' : 'Pending'}</span>
                      {detailOrd.cancelledAt && <span>• {formatDateTime(detailOrd.cancelledAt)}</span>}
                    </div>
                  </div>
                )}

                {/* Genuine RTO Status (If RTO) */}
                {detailOrd.rtoInfo?.isRto && (
                  <div className="p-3.5 bg-rose-50/80 rounded-xl border border-rose-200 space-y-1">
                    <span className="text-[10px] font-bold text-rose-800 uppercase tracking-wider block">
                      Genuine RTO (Return to Origin)
                    </span>
                    <div className="text-xs font-bold text-rose-900">
                      RTO: {detailOrd.rtoInfo.reason}
                    </div>
                    {detailOrd.rtoInfo.courierRemarks && (
                      <div className="text-[11px] text-rose-700">
                        Courier Remarks: {detailOrd.rtoInfo.courierRemarks}
                      </div>
                    )}
                  </div>
                )}

                {/* NDR Exception Status (If NDR) */}
                {detailOrd.ndrInfo?.hasNdr && (
                  <div className="p-3.5 bg-amber-50/80 rounded-xl border border-amber-200 space-y-1">
                    <span className="text-[10px] font-bold text-amber-800 uppercase tracking-wider block">
                      Non-Delivery Report (NDR) Exception
                    </span>
                    <div className="text-xs font-bold text-amber-900">
                      NDR: {detailOrd.ndrInfo.reason}
                    </div>
                    {detailOrd.ndrInfo.lastAttemptDate && (
                      <div className="text-[11px] text-amber-700">
                        Last Attempt: {formatDateTime(detailOrd.ndrInfo.lastAttemptDate)} (Attempt #{detailOrd.ndrInfo.attemptCount || 1})
                      </div>
                    )}
                  </div>
                )}

                {/* Per-Order WhatsApp Communication History */}
                <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-bold text-slate-600 uppercase tracking-wider flex items-center gap-1.5">
                      <MessageSquare className="w-3.5 h-3.5 text-emerald-600" />
                      <span>WhatsApp Activity &amp; Automation History</span>
                    </span>
                    <span className="text-[10px] font-semibold text-slate-400">
                      {detailWhatsAppLogsLoading ? 'Loading...' : `${detailWhatsAppLogs.length} event${detailWhatsAppLogs.length === 1 ? '' : 's'}`}
                    </span>
                  </div>
                  {detailWhatsAppLogsLoading ? (
                    <div className="text-xs text-slate-400 py-2">Fetching WhatsApp logs...</div>
                  ) : detailWhatsAppLogs.length === 0 ? (
                    <div className="text-xs text-slate-400 py-1">
                      No WhatsApp messages logged for this order yet.
                    </div>
                  ) : (
                    <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                      {detailWhatsAppLogs.map((wlog) => (
                        <div
                          key={wlog.id}
                          className="p-2.5 rounded-lg bg-white border border-slate-200/80 text-[11px] space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="font-semibold text-slate-900">
                                {wlog.messagePurpose ||
                                  (wlog.direction === 'inbound'
                                    ? 'Customer WhatsApp Reply'
                                    : wlog.templateName || wlog.messageType)}
                              </span>
                              {wlog.templateCategory && (
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase ${
                                    wlog.templateCategory === 'Marketing'
                                      ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                      : wlog.templateCategory === 'Utility'
                                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                      : 'bg-blue-50 text-blue-700 border border-blue-200'
                                  }`}
                                >
                                  {wlog.templateCategory}
                                </span>
                              )}
                              {wlog.templateName && wlog.direction === 'outbound' && (
                                <span className="text-[10px] text-slate-400 font-mono">
                                  {wlog.templateName}
                                </span>
                              )}
                            </div>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${
                                wlog.status === 'delivered' || wlog.status === 'read'
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : wlog.status === 'failed'
                                  ? 'bg-rose-50 text-rose-700'
                                  : wlog.status === 'received'
                                  ? 'bg-blue-50 text-blue-700'
                                  : 'bg-amber-50 text-amber-800'
                              }`}
                            >
                              {wlog.status}
                            </span>
                          </div>

                          {wlog.customerReply && (
                            <div className="flex flex-wrap items-center gap-1.5 text-slate-800">
                              <span className="text-slate-500">Selected:</span>
                              <span className="font-semibold">&ldquo;{wlog.customerReply}&rdquo;</span>
                              {wlog.resolvedActionId && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-mono text-[9px]">
                                  {wlog.resolvedActionId}
                                </span>
                              )}
                              {wlog.resolutionMethod && (
                                <span className="text-[9px] text-slate-400">
                                  via {wlog.resolutionMethod.replace(/_/g, ' ')}
                                </span>
                              )}
                            </div>
                          )}

                          {wlog.resultingAction && (
                            <div className="text-slate-600 leading-snug">
                              <span className="font-semibold text-slate-700">Action:</span> {wlog.resultingAction}
                            </div>
                          )}

                          {wlog.nextTemplateSent && (
                            <div className="text-emerald-700 leading-snug">
                              <span className="font-semibold">Next Sent:</span> {wlog.nextTemplateSent}
                            </div>
                          )}

                          {wlog.errorMessage && (
                            <div className="text-rose-600 leading-snug">
                              <span className="font-semibold">
                                Failure{wlog.errorCode ? ` (${wlog.errorCode})` : ''}:
                              </span>{' '}
                              {wlog.errorMessage}
                              {wlog.retryStatus && wlog.retryStatus !== 'none' && (
                                <span className="ml-1.5 text-[10px] font-medium text-amber-700">
                                  [Retry: {wlog.retryStatus} ({wlog.retryCount}/{wlog.maxRetries})]
                                </span>
                              )}
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[10px] text-slate-400 font-mono pt-0.5">
                            <span>
                              {wlog.direction === 'inbound' ? 'Received' : 'Sent'}: {formatDateTime(wlog.sentAt)}
                            </span>
                            {wlog.deliveredAt && <span>Delivered: {formatDateTime(wlog.deliveredAt)}</span>}
                            {wlog.readAt && <span>Read: {formatDateTime(wlog.readAt)}</span>}
                            {wlog.processingStatus && (
                              <span className="text-slate-500">
                                State: {wlog.processingStatus.replace(/_/g, ' ')}
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Complete Chronological Order Audit Timeline */}
                <OrderActivityLog order={detailOrd} />

                {/* Customer COD Eligibility Card */}
                {(() => {
                  const customerMobile = detailOrd.customer?.phone || detailOrd.customer?.mobile || '';
                  const isCodAllowed = getCustomerCodEligibility(customerMobile);
                  return (
                    <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200 flex items-center justify-between text-xs">
                      <div>
                        <div className="text-[10px] font-semibold text-slate-400 uppercase tracking-wider">
                          Customer COD Eligibility
                        </div>
                        <div className="flex items-center gap-1.5 mt-0.5">
                          <span className={`w-2 h-2 rounded-full ${isCodAllowed ? 'bg-emerald-500' : 'bg-rose-500'}`} />
                          <span className={`font-bold ${isCodAllowed ? 'text-emerald-700' : 'text-rose-700'}`}>
                            {isCodAllowed ? 'COD Allowed' : 'COD Restricted (Previous RTO)'}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setCustomerCodOverride(customerMobile, !isCodAllowed);
                          showToast(`Customer COD eligibility updated to ${!isCodAllowed ? 'Allowed' : 'Restricted'}`);
                        }}
                        className="px-2.5 py-1 bg-white border border-slate-300 rounded text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer shadow-2xs"
                      >
                        {isCodAllowed ? 'Restrict COD' : 'Allow COD (Override)'}
                      </button>
                    </div>
                  );
                })()}
              </div>

              {/* Drawer Footer Actions */}
              <div className="p-4 border-t border-slate-200 bg-slate-50/90 flex flex-wrap items-center justify-between gap-2.5 shrink-0">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedOrderForPrint(detailOrd);
                      setPrintModalTab('invoice');
                    }}
                    className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-medium text-slate-700 hover:bg-slate-50 cursor-pointer flex items-center gap-1.5"
                  >
                    <FileText className="w-3.5 h-3.5" />
                    <span>Invoice</span>
                  </button>

                  {hasRealDelhiveryAwb(detailOrd) && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedOrderForPrint(detailOrd);
                        setPrintModalTab('label');
                      }}
                      className="px-3 py-1.5 bg-indigo-50 border border-indigo-200 rounded-lg text-xs font-semibold text-indigo-800 hover:bg-indigo-100 cursor-pointer flex items-center gap-1.5"
                    >
                      <Tag className="w-3.5 h-3.5" />
                      <span>Label Preview</span>
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {!detailOrd.rtoInfo?.isRto && (detailCat === 'In Transit' || detailCat === 'Completed') && (
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => setIsRtoDropdownOpen(!isRtoDropdownOpen)}
                        className="px-3 py-1.5 bg-rose-50 border border-rose-200 text-rose-700 rounded-lg text-xs font-semibold hover:bg-rose-100 cursor-pointer flex items-center gap-1.5"
                      >
                        <AlertOctagon className="w-3.5 h-3.5" />
                        <span>Mark RTO</span>
                        <ChevronDown className="w-3 h-3" />
                      </button>
                      {isRtoDropdownOpen && (
                        <div className="absolute right-0 bottom-full mb-1 w-56 bg-white rounded-xl shadow-xl border border-slate-200 p-1.5 z-50 text-xs">
                          <div className="px-2 py-1 text-[10px] font-semibold text-slate-400 uppercase">
                            Select Genuine RTO Reason
                          </div>
                          {RTO_REASONS.map((reason) => (
                            <button
                              key={reason}
                              type="button"
                              onClick={() => {
                                markOrderAsRto(detailOrd.id, reason, 'Admin marked genuine RTO');
                                showToast(`Order ${detailOrd.id} marked as Genuine RTO: ${reason}.`);
                                setIsRtoDropdownOpen(false);
                                setSelectedOrderForDetails(null);
                              }}
                              className="w-full text-left px-2.5 py-1.5 rounded hover:bg-rose-50 text-slate-800 hover:text-rose-900 font-medium cursor-pointer transition"
                            >
                              {reason}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {detailCat === 'Upcoming' && (
                    <>
                      <button
                        type="button"
                        onClick={() => openManualConfirmModal(detailOrd)}
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-bold cursor-pointer flex items-center gap-1.5 shadow-xs"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>Confirm Manually</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openSingleCancelModal(detailOrd)}
                        className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded-lg text-xs font-semibold cursor-pointer flex items-center gap-1.5"
                      >
                        <XCircle className="w-3.5 h-3.5" />
                        <span>Cancel</span>
                      </button>
                    </>
                  )}

                  {detailCat === 'Confirmed' && (
                    <button
                      type="button"
                      onClick={() => void handleGenerateLabelAndMoveToRtd(detailOrd)}
                      disabled={generatingLabelOrderId === detailOrd.id}
                      className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white rounded-lg text-xs font-bold cursor-pointer flex items-center gap-1.5 shadow-xs"
                    >
                      {generatingLabelOrderId === detailOrd.id ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {generatingLabelOrderId === detailOrd.id
                          ? 'Generating...'
                          : 'Generate & Download Label → RTD'}
                      </span>
                    </button>
                  )}

                  {detailCat === 'RTD' && (
                    <>
                      <button
                        type="button"
                        onClick={() => void handleDownloadBatchLabels([detailOrd.id])}
                        disabled={isBulkDownloadingLabels}
                        className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold cursor-pointer flex items-center gap-1.5"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Download Label</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleVerifyDelhiveryPickup(detailOrd)}
                        disabled={verifyingAwb === getOrderAwb(detailOrd)}
                        className="px-3 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg text-xs font-semibold cursor-pointer flex items-center gap-1.5"
                      >
                        <RotateCcw
                          className={`w-3.5 h-3.5 ${
                            verifyingAwb === getOrderAwb(detailOrd) ? 'animate-spin' : ''
                          }`}
                        />
                        <span>Check Scan</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 9. PRINT MODAL (Invoice & Delhivery Label - Single & Bulk Batch) */}
      {(selectedOrderForPrint || (selectedBulkOrdersForPrint && selectedBulkOrdersForPrint.length > 0)) && (
        <OrderPrintModal
          isOpen={true}
          order={
            selectedOrderForPrint
              ? orders.find((o) => o.id === selectedOrderForPrint.id) || selectedOrderForPrint
              : null
          }
          orders={
            selectedBulkOrdersForPrint
              ? selectedBulkOrdersForPrint.map((so) => orders.find((o) => o.id === so.id) || so)
              : undefined
          }
          initialTab={printModalTab}
          onLabelDownloaded={(oid, movedToRtd) => {
            if (movedToRtd) {
              showToast(`Shipping label downloaded for Order ${oid}. Automatically moved to RTD!`, 'success');
            }
          }}
          onClose={() => {
            setSelectedOrderForPrint(null);
            setSelectedBulkOrdersForPrint(null);
          }}
        />
      )}

      {/* 10. WHATSAPP MODAL */}
      {selectedOrderForWhatsApp && (
        <WhatsAppOrderModal
          isOpen={true}
          order={selectedOrderForWhatsApp}
          onClose={() => setSelectedOrderForWhatsApp(null)}
        />
      )}

      {/* 11. DATE RANGE EXPORT CSV MODAL */}
      {isDateExportModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto overscroll-contain animate-in fade-in duration-150"
          onClick={(e) => {
            if (e.target === e.currentTarget) setIsDateExportModalOpen(false);
          }}
        >
          <div
            className="relative bg-white rounded-2xl max-w-lg w-full max-h-[90vh] sm:max-h-[85vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden animate-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Sticky Header */}
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-slate-100 px-5 py-3.5 bg-white shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-50 text-emerald-700 flex items-center justify-center font-bold shrink-0">
                  <Calendar className="w-4 h-4" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 leading-tight">
                    Export Orders by Date (CSV)
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Download full audit report with customer, shipping &amp; SKU details
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setIsDateExportModalOpen(false)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 hover:bg-slate-100 transition cursor-pointer shrink-0"
                title="Close (Esc)"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Scrollable Body */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 overscroll-contain text-xs">
              {/* Presets Grid */}
              <div>
                <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wide block mb-2">
                  Select Date Range
                </label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  {[
                    { id: 'today', label: 'Today', desc: 'Past 24h' },
                    { id: 'yesterday', label: 'Yesterday', desc: '1 day ago' },
                    { id: '7days', label: 'Last 7 Days', desc: 'Past week' },
                    { id: '30days', label: 'Last 30 Days', desc: '1 month' },
                    { id: 'this_month', label: 'This Month', desc: 'Current calendar' },
                    { id: 'last_month', label: 'Last Month', desc: 'Previous month' },
                    { id: 'all', label: 'All Time', desc: `All ${orders.length} orders` },
                    { id: 'custom', label: 'Custom Range', desc: 'Pick dates' },
                  ].map((preset) => {
                    const active = exportDatePreset === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => setExportDatePreset(preset.id as any)}
                        className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                          active
                            ? 'border-emerald-600 bg-emerald-50/60 ring-1 ring-emerald-600'
                            : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'
                        }`}
                      >
                        <span className={`block font-bold text-xs ${active ? 'text-emerald-950' : 'text-slate-800'}`}>
                          {preset.label}
                        </span>
                        <span className={`block text-[10px] mt-0.5 ${active ? 'text-emerald-700' : 'text-slate-400'}`}>
                          {preset.desc}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Custom Date Inputs (Only when 'custom' is active) */}
              {exportDatePreset === 'custom' && (
                <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200 space-y-2.5 animate-in fade-in duration-150">
                  <div className="font-semibold text-slate-800 text-[11px] flex items-center gap-1.5">
                    <Calendar className="w-3.5 h-3.5 text-slate-500" />
                    <span>Choose Start &amp; End Dates:</span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        From Date:
                      </label>
                      <input
                        type="date"
                        value={exportCustomStart}
                        onChange={(e) => setExportCustomStart(e.target.value)}
                        className="w-full px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-xs text-slate-900 focus:outline-none focus:border-slate-900 font-medium"
                      />
                    </div>
                    <div>
                      <label className="text-[10px] font-bold text-slate-500 block mb-1">
                        To Date:
                      </label>
                      <input
                        type="date"
                        value={exportCustomEnd}
                        onChange={(e) => setExportCustomEnd(e.target.value)}
                        className="w-full px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-xs text-slate-900 focus:outline-none focus:border-slate-900 font-medium"
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Order Status Filter (Optional scope) */}
              <div>
                <label className="text-[11px] font-bold text-slate-700 uppercase tracking-wide block mb-1.5">
                  Order Status Scope
                </label>
                <select
                  value={exportStatusScope}
                  onChange={(e) => setExportStatusScope(e.target.value as any)}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-800 focus:outline-none focus:border-slate-900 font-medium cursor-pointer"
                >
                  <option value="ALL">All Order Statuses (Full Historical Audit)</option>
                  <option value="Upcoming">Upcoming (Awaiting Confirmation)</option>
                  <option value="Confirmed">Confirmed Orders</option>
                  <option value="RTD">Ready To Dispatch (RTD)</option>
                  <option value="In Transit">In Transit (With Courier)</option>
                  <option value="Completed">Completed / Delivered</option>
                  <option value="Cancelled">Cancelled / Expired</option>
                </select>
              </div>

              {/* Live Preview Summary Card */}
              <div className="p-3.5 rounded-xl bg-slate-900 text-white space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-slate-300">Matching Records:</span>
                  <span className="text-xs font-black px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                    {matchingOrdersForExport.length} Orders
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 pt-1 border-t border-slate-800 text-[11px]">
                  <div>
                    <span className="text-slate-400 block text-[10px]">Total Revenue:</span>
                    <strong className="text-white text-xs">₹{exportStats.revenue.toLocaleString('en-IN')}</strong>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[10px]">Items / Units:</span>
                    <strong className="text-white text-xs">{exportStats.items} units</strong>
                  </div>
                </div>
                <p className="text-[10px] text-slate-400 leading-relaxed pt-1">
                  ✓ Includes customer address, phone, item SKUs, sizes, payment details, courier partner, AWB number, NDR &amp; RTO reports.
                </p>
              </div>
            </div>

            {/* Sticky Footer */}
            <div className="sticky bottom-0 z-10 border-t border-slate-100 px-5 py-3 bg-slate-50/95 backdrop-blur-xs flex items-center justify-between text-xs shrink-0">
              <button
                type="button"
                onClick={() => setIsDateExportModalOpen(false)}
                className="px-3.5 py-1.5 border border-slate-200 text-slate-700 hover:bg-slate-100 rounded-xl font-medium transition cursor-pointer"
              >
                Cancel
              </button>

              <button
                type="button"
                onClick={handleExecuteDateExport}
                disabled={matchingOrdersForExport.length === 0}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white rounded-xl font-bold transition cursor-pointer flex items-center gap-1.5 shadow-sm"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Download CSV ({matchingOrdersForExport.length} Orders)</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* 12. MANUAL ORDER CONFIRMATION DIALOG (Requires explicit customer contact confirmation) */}
      {manualConfirmOrder && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => {
            if (!isSubmittingManualConfirm) setManualConfirmOrder(null);
          }}
        >
          <div
            className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center shrink-0">
                  <UserCheck className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Confirm Order Manually</h3>
                  <p className="text-[11px] text-slate-500">
                    Order {manualConfirmOrder.id} • Works independently of Meta WhatsApp API
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isSubmittingManualConfirm}
                onClick={() => setManualConfirmOrder(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Customer:</span>
                <span className="font-semibold text-slate-900">{manualConfirmOrder.customer?.name}</span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Phone (Call / WhatsApp):</span>
                <span className="font-mono font-bold text-slate-900 select-all">
                  {manualConfirmOrder.customer?.phone || manualConfirmOrder.customer?.mobile || 'N/A'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-slate-500">Amount &amp; Mode:</span>
                <span className="font-bold text-slate-900">
                  ₹{manualConfirmOrder.total.toLocaleString('en-IN')} ({manualConfirmOrder.paymentMode || 'COD'})
                </span>
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Confirmation Source
              </label>
              <select
                value={manualConfirmSource}
                onChange={(e) =>
                  setManualConfirmSource(e.target.value as NonNullable<Order['confirmationSource']>)
                }
                className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-900 font-medium focus:outline-none focus:border-slate-900 cursor-pointer"
              >
                <option value="Phone Call">Phone Call</option>
                <option value="WhatsApp Direct">WhatsApp Direct</option>
                <option value="SMS / Callback">SMS / Callback</option>
                <option value="Repeat Verified Customer">Repeat Verified Customer</option>
                <option value="Other">Other</option>
              </select>
            </div>

            <label className="flex items-start gap-2.5 p-3 rounded-xl border border-emerald-200 bg-emerald-50/50 cursor-pointer text-xs text-emerald-950">
              <input
                type="checkbox"
                checked={manualConfirmChecked}
                onChange={(e) => setManualConfirmChecked(e.target.checked)}
                className="mt-0.5 w-4 h-4 rounded border-emerald-400 text-emerald-600 focus:ring-emerald-600 cursor-pointer shrink-0"
              />
              <span className="leading-snug font-medium">
                I confirm that I have verified this order with the customer via {manualConfirmSource}.
              </span>
            </label>

            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Optional Admin Note
              </label>
              <input
                type="text"
                value={manualConfirmNote}
                onChange={(e) => setManualConfirmNote(e.target.value)}
                placeholder="e.g. Verified address & COD amount on phone call"
                className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-900 focus:outline-none focus:border-slate-900"
              />
            </div>

            <p className="text-[11px] text-slate-500 leading-relaxed">
              This will move the order from <strong>Upcoming → Confirmed</strong> and record your admin ID, confirmation source, and timestamp in the audit timeline.
            </p>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={isSubmittingManualConfirm}
                onClick={() => setManualConfirmOrder(null)}
                className="px-3.5 py-2 border border-slate-200 text-slate-700 hover:bg-slate-50 rounded-lg text-xs font-semibold cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!manualConfirmChecked || isSubmittingManualConfirm}
                onClick={() => void handleSubmitManualConfirm()}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-45 text-white rounded-lg text-xs font-bold cursor-pointer flex items-center gap-1.5 shadow-xs"
              >
                {isSubmittingManualConfirm ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Check className="w-3.5 h-3.5" />
                )}
                <span>{isSubmittingManualConfirm ? 'Confirming...' : 'Confirm Order Now'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 13. SINGLE ATOMIC CANCEL ORDER MODAL */}
      {singleCancelOrder && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => {
            if (!isSubmittingSingleCancel) setSingleCancelOrder(null);
          }}
        >
          <div
            className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-rose-50 border border-rose-200 text-rose-600 flex items-center justify-center shrink-0">
                  <XCircle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900">Cancel Order {singleCancelOrder.id}?</h3>
                  <p className="text-[11px] text-slate-500">
                    Inventory &amp; payment records will synchronize atomically once.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={isSubmittingSingleCancel}
                onClick={() => setSingleCancelOrder(null)}
                className="p-1 text-slate-400 hover:text-slate-700 rounded-lg cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Finalized Cancellation Reason
              </label>
              <select
                value={
                  FINALIZED_CANCELLATION_REASONS.includes(singleCancelReason as any)
                    ? singleCancelReason
                    : 'Other reason'
                }
                onChange={(e) => {
                  const reasonVal = e.target.value;
                  setSingleCancelReason(reasonVal);
                  setSingleCancelCategory('customer_requested');
                }}
                className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-900 font-medium focus:outline-none focus:border-slate-900 cursor-pointer"
              >
                {FINALIZED_CANCELLATION_REASONS.map((reasonLabel) => (
                  <option key={reasonLabel} value={reasonLabel}>
                    {reasonLabel}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                Cancellation Source Category
              </label>
              <select
                value={singleCancelCategory}
                onChange={(e) =>
                  setSingleCancelCategory(e.target.value as NonNullable<Order['cancellationCategory']>)
                }
                className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-xs text-slate-900 font-medium focus:outline-none focus:border-slate-900 cursor-pointer"
              >
                <option value="customer_requested">Customer requested cancellation</option>
                <option value="customer_replied_no">Customer replied NO</option>
                <option value="timeout_48h">48-hour confirmation timeout</option>
                <option value="payment_failure">Payment failure</option>
                <option value="admin_cancelled">Admin cancellation</option>
                <option value="other">Other</option>
              </select>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={isSubmittingSingleCancel}
                onClick={() => setSingleCancelOrder(null)}
                className="px-3.5 py-2 border border-slate-200 text-slate-700 hover:bg-slate-50 rounded-lg text-xs font-semibold cursor-pointer"
              >
                Keep Order
              </button>
              <button
                type="button"
                disabled={isSubmittingSingleCancel}
                onClick={() => void handleSubmitSingleCancel()}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-lg text-xs font-bold cursor-pointer flex items-center gap-1.5 shadow-xs"
              >
                {isSubmittingSingleCancel ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <XCircle className="w-3.5 h-3.5" />
                )}
                <span>{isSubmittingSingleCancel ? 'Cancelling...' : 'Confirm Cancel'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
