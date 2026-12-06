import React, { useMemo, useState } from 'react';
import {
  PieChart,
  Pie,
  Cell,
  Tooltip,
  ResponsiveContainer,
} from 'recharts';
import {
  XCircle,
  Calendar,
  CreditCard,
  Banknote,
  Package,
  ShieldCheck,
  Inbox,
} from 'lucide-react';
import { Order } from '../../types';
import {
  FINALIZED_CANCELLATION_REASONS,
  FinalizedCancellationReason,
  CANCELLATION_REASON_COLORS,
  normalizeCancellationReason,
} from '../../utils/cancellationReasons';

export type CancellationDatePreset =
  | 'all'
  | 'today'
  | '7d'
  | '30d'
  | '6m'
  | '1y'
  | 'custom';

interface CancellationAnalyticsSectionProps {
  orders: Order[];
}

export interface CancellationAnalyticsComputation {
  totalCancellations: number;
  dailyCount: number;
  weeklyCount: number;
  monthlyCount: number;
  codCancellations: number;
  prepaidCancellations: number;
  historicalRetainedCount: number;
  reasonBreakdown: Array<{
    reason: FinalizedCancellationReason;
    count: number;
    percentage: number;
    color: string;
  }>;
  productBreakdown: Array<{
    productName: string;
    cancelledOrders: number;
    cancelledUnits: number;
  }>;
}

export function isOrderCancelledRecord(order: Order): boolean {
  const st = String(order?.orderStatus || '').toLowerCase();
  return st.includes('cancel') || st.includes('expire') || order?.isExpired === true;
}

function getCancellationTimestampMs(order: Order): number {
  const raw = order.cancelledAt || order.expiredAt || order.updatedAt || order.createdAt;
  const ms = raw ? new Date(raw).getTime() : NaN;
  return Number.isFinite(ms) ? ms : 0;
}

export function computeCancellationAnalytics(
  orders: Order[],
  options?: {
    preset?: CancellationDatePreset;
    customStart?: string;
    customEnd?: string;
    nowMs?: number;
  }
): CancellationAnalyticsComputation {
  const nowMs = options?.nowMs ?? Date.now();
  const preset = options?.preset ?? 'all';

  // Deduplicate orders by ID so every cancelled order is counted strictly ONCE
  const uniqueOrdersMap = new Map<string, Order>();
  for (const o of Array.isArray(orders) ? orders : []) {
    if (o && o.id && !uniqueOrdersMap.has(o.id)) {
      uniqueOrdersMap.set(o.id, o);
    }
  }
  const uniqueOrders = Array.from(uniqueOrdersMap.values());

  // Determine date-range bounds
  let startMs: number | null = null;
  let endMs: number | null = null;
  const nowDate = new Date(nowMs);
  if (preset === 'today') {
    const startOfDay = new Date(nowDate);
    startOfDay.setHours(0, 0, 0, 0);
    startMs = startOfDay.getTime();
    endMs = nowMs;
  } else if (preset === '7d') {
    startMs = nowMs - 7 * 24 * 60 * 60 * 1000;
    endMs = nowMs;
  } else if (preset === '30d') {
    startMs = nowMs - 30 * 24 * 60 * 60 * 1000;
    endMs = nowMs;
  } else if (preset === '6m') {
    startMs = nowMs - 183 * 24 * 60 * 60 * 1000;
    endMs = nowMs;
  } else if (preset === '1y') {
    startMs = nowMs - 365 * 24 * 60 * 60 * 1000;
    endMs = nowMs;
  } else if (preset === 'custom') {
    if (options?.customStart) {
      const s = new Date(`${options.customStart}T00:00:00`).getTime();
      if (Number.isFinite(s)) startMs = s;
    }
    if (options?.customEnd) {
      const e = new Date(`${options.customEnd}T23:59:59.999`).getTime();
      if (Number.isFinite(e)) endMs = e;
    }
  }

  const inRange = (tsMs: number) => {
    if (startMs !== null && tsMs < startMs) return false;
    if (endMs !== null && tsMs > endMs) return false;
    return true;
  };

  const cancelledInRange: Order[] = [];
  let historicalRetainedCount = 0;

  for (const o of uniqueOrders) {
    if (isOrderCancelledRecord(o)) {
      const ts = getCancellationTimestampMs(o);
      if (preset === 'all' || inRange(ts)) {
        cancelledInRange.push(o);
      }
    } else if (
      o.retainedHistorically === true ||
      Boolean(o.manualFollowUpReason && o.manualFollowUpReason.includes('Customer requested order edit'))
    ) {
      const ts = o.updatedAt ? new Date(o.updatedAt).getTime() : new Date(o.createdAt || 0).getTime();
      if (preset === 'all' || inRange(ts)) {
        historicalRetainedCount++;
      }
    }
  }

  // Rolling Daily / Weekly / Monthly counts across all real cancelled records
  const startOfToday = new Date(nowDate);
  startOfToday.setHours(0, 0, 0, 0);
  const dayStartMs = startOfToday.getTime();
  const weekStartMs = nowMs - 7 * 24 * 60 * 60 * 1000;
  const monthStartMs = nowMs - 30 * 24 * 60 * 60 * 1000;

  let dailyCount = 0;
  let weeklyCount = 0;
  let monthlyCount = 0;
  for (const o of uniqueOrders) {
    if (!isOrderCancelledRecord(o)) continue;
    const ts = getCancellationTimestampMs(o);
    if (ts >= dayStartMs) dailyCount++;
    if (ts >= weekStartMs) weeklyCount++;
    if (ts >= monthStartMs) monthlyCount++;
  }

  // Exact 7 finalized reason buckets — every cancelled order counted ONCE
  const reasonCounts: Record<FinalizedCancellationReason, number> = {
    'Product / Design issue': 0,
    'Delivery time is too long': 0,
    'Ordered by mistake': 0,
    'No longer need the product': 0,
    'Purchased elsewhere': 0,
    'Price is too high': 0,
    'Other reason': 0,
  };

  let codCancellations = 0;
  let prepaidCancellations = 0;
  const productMap = new Map<string, { cancelledOrders: number; cancelledUnits: number }>();

  for (const o of cancelledInRange) {
    const rawReason = o.cancellationReasonExact || o.cancellationReason || o.whatsappReply || '';
    const exactLabel = normalizeCancellationReason(rawReason);
    reasonCounts[exactLabel] += 1;

    if (String(o.paymentMode || '').toUpperCase() === 'PREPAID') {
      prepaidCancellations += 1;
    } else {
      codCancellations += 1;
    }

    const seenProductsInOrder = new Set<string>();
    const items = Array.isArray(o.items) ? o.items : [];
    for (const item of items) {
      const pname = String(item?.name || 'Unnamed Product').trim();
      const qty = Math.max(1, Number(item?.quantity || 1));
      const existing = productMap.get(pname) || { cancelledOrders: 0, cancelledUnits: 0 };
      if (!seenProductsInOrder.has(pname)) {
        existing.cancelledOrders += 1;
        seenProductsInOrder.add(pname);
      }
      existing.cancelledUnits += qty;
      productMap.set(pname, existing);
    }
  }

  const totalCancellations = cancelledInRange.length;

  const reasonBreakdown = FINALIZED_CANCELLATION_REASONS.map((reason) => {
    const count = reasonCounts[reason];
    const percentage =
      totalCancellations > 0 ? Math.round((count / totalCancellations) * 1000) / 10 : 0;
    return {
      reason,
      count,
      percentage,
      color: CANCELLATION_REASON_COLORS[reason],
    };
  });

  const productBreakdown = Array.from(productMap.entries())
    .map(([productName, stats]) => ({
      productName,
      cancelledOrders: stats.cancelledOrders,
      cancelledUnits: stats.cancelledUnits,
    }))
    .sort((a, b) => b.cancelledOrders - a.cancelledOrders || b.cancelledUnits - a.cancelledUnits)
    .slice(0, 8);

  return {
    totalCancellations,
    dailyCount,
    weeklyCount,
    monthlyCount,
    codCancellations,
    prepaidCancellations,
    historicalRetainedCount,
    reasonBreakdown,
    productBreakdown,
  };
}

export const CancellationAnalyticsSection: React.FC<CancellationAnalyticsSectionProps> = ({
  orders,
}) => {
  const [datePreset, setDatePreset] = useState<CancellationDatePreset>('all');
  const [customStart, setCustomStart] = useState<string>('');
  const [customEnd, setCustomEnd] = useState<string>('');

  const analytics = useMemo(
    () =>
      computeCancellationAnalytics(orders, {
        preset: datePreset,
        customStart,
        customEnd,
      }),
    [orders, datePreset, customStart, customEnd]
  );

  const nonZeroChartData = useMemo(
    () => analytics.reasonBreakdown.filter((r) => r.count > 0),
    [analytics.reasonBreakdown]
  );

  const presetLabels: Array<{ id: CancellationDatePreset; label: string }> = [
    { id: 'all', label: 'All Time' },
    { id: 'today', label: 'Today' },
    { id: '7d', label: '7 Days' },
    { id: '30d', label: '30 Days' },
    { id: '6m', label: '6 Months' },
    { id: '1y', label: '1 Year' },
    { id: 'custom', label: 'Custom' },
  ];

  return (
    <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 shadow-xs space-y-5">
      {/* Header & Date-Range Filter */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3 border-b border-slate-100 pb-4">
        <div>
          <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
            <XCircle className="w-4 h-4 text-rose-600" />
            <span>Cancellation Analytics</span>
          </h3>
          <p className="text-xs text-slate-500 mt-0.5">
            Live database metrics across RedMode&apos;s 7 finalized WhatsApp cancellation reasons. Every cancelled order is counted once.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 bg-slate-100 p-1 rounded-xl flex-wrap">
            {presetLabels.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => setDatePreset(p.id)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition cursor-pointer ${
                  datePreset === p.id
                    ? 'bg-slate-900 text-white shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          {datePreset === 'custom' && (
            <div className="flex items-center gap-1.5 text-xs">
              <Calendar className="w-3.5 h-3.5 text-slate-400" />
              <input
                type="date"
                value={customStart}
                onChange={(e) => setCustomStart(e.target.value)}
                className="px-2 py-1 border border-slate-300 rounded-lg text-xs text-slate-800 bg-white"
              />
              <span className="text-slate-400">to</span>
              <input
                type="date"
                value={customEnd}
                onChange={(e) => setCustomEnd(e.target.value)}
                className="px-2 py-1 border border-slate-300 rounded-lg text-xs text-slate-800 bg-white"
              />
            </div>
          )}
        </div>
      </div>

      {/* Top KPI Summary Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
        <div className="p-3.5 rounded-xl bg-rose-50/70 border border-rose-200/80">
          <p className="text-[11px] font-semibold text-rose-700 uppercase tracking-wide">Total Cancellations</p>
          <p className="text-2xl font-bold text-rose-900 mt-1">{analytics.totalCancellations}</p>
          <p className="text-[10px] text-rose-600/80 mt-0.5">Selected range</p>
        </div>

        <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
          <p className="text-[11px] font-semibold text-slate-500 uppercase tracking-wide">Today / 7d / 30d</p>
          <p className="text-lg font-bold text-slate-900 mt-1.5">
            {analytics.dailyCount} <span className="text-slate-300">/</span> {analytics.weeklyCount}{' '}
            <span className="text-slate-300">/</span> {analytics.monthlyCount}
          </p>
          <p className="text-[10px] text-slate-500 mt-0.5">Rolling DB counts</p>
        </div>

        <div className="p-3.5 rounded-xl bg-amber-50/60 border border-amber-200/80">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold text-amber-800 uppercase tracking-wide">COD Cancelled</p>
            <Banknote className="w-3.5 h-3.5 text-amber-600" />
          </div>
          <p className="text-2xl font-bold text-amber-950 mt-1">{analytics.codCancellations}</p>
          <p className="text-[10px] text-amber-700 mt-0.5">
            {analytics.totalCancellations > 0
              ? `${Math.round((analytics.codCancellations / analytics.totalCancellations) * 100)}% of cancelled`
              : '0% of cancelled'}
          </p>
        </div>

        <div className="p-3.5 rounded-xl bg-indigo-50/60 border border-indigo-200/80">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold text-indigo-800 uppercase tracking-wide">Prepaid Cancelled</p>
            <CreditCard className="w-3.5 h-3.5 text-indigo-600" />
          </div>
          <p className="text-2xl font-bold text-indigo-950 mt-1">{analytics.prepaidCancellations}</p>
          <p className="text-[10px] text-indigo-700 mt-0.5">
            {analytics.totalCancellations > 0
              ? `${Math.round((analytics.prepaidCancellations / analytics.totalCancellations) * 100)}% of cancelled`
              : '0% of cancelled'}
          </p>
        </div>

        <div className="p-3.5 rounded-xl bg-emerald-50/60 border border-emerald-200/80">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold text-emerald-800 uppercase tracking-wide">Retained (Historical)</p>
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600" />
          </div>
          <p className="text-2xl font-bold text-emerald-950 mt-1">{analytics.historicalRetainedCount}</p>
          <p className="text-[10px] text-emerald-700 mt-0.5">Recorded DB edits</p>
        </div>

        <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-semibold text-slate-600 uppercase tracking-wide">Products Impacted</p>
            <Package className="w-3.5 h-3.5 text-slate-500" />
          </div>
          <p className="text-2xl font-bold text-slate-900 mt-1">{analytics.productBreakdown.length}</p>
          <p className="text-[10px] text-slate-500 mt-0.5">Unique items</p>
        </div>
      </div>

      {/* Exact 7 Finalized Cancellation Reason Cards */}
      <div>
        <div className="flex items-center justify-between mb-2.5">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-500">
            Cancellation Reasons Breakdown (7 Finalized Reasons)
          </h4>
          <span className="text-[11px] font-medium text-slate-500">
            Sum: {analytics.reasonBreakdown.reduce((s, r) => s + r.count, 0)} / Total: {analytics.totalCancellations}
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-7 gap-2.5">
          {analytics.reasonBreakdown.map((item) => (
            <div
              key={item.reason}
              className="p-3 rounded-xl border border-slate-200 bg-slate-50/50 hover:bg-white transition flex flex-col justify-between gap-2"
            >
              <div className="flex items-start gap-2">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0 mt-1"
                  style={{ backgroundColor: item.color }}
                />
                <span className="text-[11px] font-semibold text-slate-800 leading-snug">
                  {item.reason}
                </span>
              </div>
              <div className="flex items-baseline justify-between pt-1 border-t border-slate-100">
                <span className="text-xl font-bold text-slate-900">{item.count}</span>
                <span className="text-[11px] font-semibold text-slate-500">
                  {item.percentage.toFixed(1)}%
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Donut Chart + Product-wise Cancellations */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 pt-2">
        {/* Donut Chart */}
        <div className="lg:col-span-7 p-4 rounded-xl border border-slate-200 bg-slate-50/40">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 mb-3">
            Reason Distribution (Donut Chart)
          </h4>

          {analytics.totalCancellations === 0 ? (
            <div className="h-[260px] flex flex-col items-center justify-center text-center px-4">
              <div className="w-11 h-11 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center mb-2.5">
                <Inbox className="w-5 h-5" />
              </div>
              <p className="text-sm font-semibold text-slate-700">No cancellation records found</p>
              <p className="text-xs text-slate-500 mt-1 max-w-xs">
                There are 0 cancelled orders in the selected date range. Charts and reason counts will populate automatically from live orders.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-center">
              <div className="md:col-span-6 h-[250px] relative">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={nonZeroChartData}
                      dataKey="count"
                      nameKey="reason"
                      cx="50%"
                      cy="50%"
                      innerRadius={58}
                      outerRadius={94}
                      paddingAngle={2}
                      stroke="#ffffff"
                      strokeWidth={2}
                    >
                      {nonZeroChartData.map((entry) => (
                        <Cell key={entry.reason} fill={entry.color} />
                      ))}
                    </Pie>
                    <Tooltip
                      formatter={(value: any, _name: any, props: any) => [
                        `${value} (${props?.payload?.percentage?.toFixed?.(1) ?? '0.0'}%)`,
                        props?.payload?.reason || 'Reason',
                      ]}
                      contentStyle={{
                        borderRadius: '10px',
                        border: '1px solid #e2e8f0',
                        fontSize: '12px',
                      }}
                    />
                  </PieChart>
                </ResponsiveContainer>
                <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                  <span className="text-2xl font-bold text-slate-900">
                    {analytics.totalCancellations}
                  </span>
                  <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                    Cancelled
                  </span>
                </div>
              </div>

              <div className="md:col-span-6 space-y-2">
                {analytics.reasonBreakdown.map((item) => (
                  <div
                    key={item.reason}
                    className="flex items-center justify-between gap-2 text-xs py-1 border-b border-slate-100 last:border-b-0"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-2.5 h-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: item.color }}
                      />
                      <span className="text-slate-700 font-medium truncate" title={item.reason}>
                        {item.reason}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 font-mono">
                      <span className="font-bold text-slate-900">{item.count}</span>
                      <span className="text-[11px] text-slate-500 w-12 text-right">
                        {item.percentage.toFixed(1)}%
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Product-Wise Cancellations */}
        <div className="lg:col-span-5 p-4 rounded-xl border border-slate-200 bg-slate-50/40 flex flex-col">
          <h4 className="text-xs font-bold uppercase tracking-wider text-slate-600 mb-3">
            Product-Wise Cancellations
          </h4>
          {analytics.productBreakdown.length === 0 ? (
            <div className="flex-1 min-h-[220px] flex flex-col items-center justify-center text-center px-4">
              <p className="text-xs font-medium text-slate-500">
                No cancelled products in the selected date range.
              </p>
            </div>
          ) : (
            <div className="space-y-2 overflow-y-auto max-h-[260px] pr-1">
              {analytics.productBreakdown.map((prod) => (
                <div
                  key={prod.productName}
                  className="flex items-center justify-between gap-3 p-2.5 rounded-lg bg-white border border-slate-200/80"
                >
                  <span className="text-xs font-medium text-slate-800 truncate" title={prod.productName}>
                    {prod.productName}
                  </span>
                  <div className="flex items-center gap-2 shrink-0 text-[11px]">
                    <span className="px-2 py-0.5 rounded bg-rose-50 text-rose-700 font-bold">
                      {prod.cancelledOrders} order{prod.cancelledOrders === 1 ? '' : 's'}
                    </span>
                    <span className="text-slate-500 font-mono">{prod.cancelledUnits} qty</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
