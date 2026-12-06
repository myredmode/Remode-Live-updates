/**
 * Canonical finalized WhatsApp & Admin Panel cancellation reasons for RedMode.
 * Every cancelled order maps cleanly to one of these 7 exact labels.
 */
export const FINALIZED_CANCELLATION_REASONS = [
  'Product / Design issue',
  'Delivery time is too long',
  'Ordered by mistake',
  'No longer need the product',
  'Purchased elsewhere',
  'Price is too high',
  'Other reason',
] as const;

export type FinalizedCancellationReason = (typeof FINALIZED_CANCELLATION_REASONS)[number];

export const PRODUCT_DESIGN_ISSUE_REASON: FinalizedCancellationReason = 'Product / Design issue';

export const CANCELLATION_REASON_COLORS: Record<FinalizedCancellationReason, string> = {
  'Product / Design issue': '#E11D48',
  'Delivery time is too long': '#F59E0B',
  'Ordered by mistake': '#6366F1',
  'No longer need the product': '#0EA5E9',
  'Purchased elsewhere': '#8B5CF6',
  'Price is too high': '#EC4899',
  'Other reason': '#64748B',
};

/**
 * Normalizes any raw customer WhatsApp reply, button payload, or legacy/admin reason string
 * to one of the exact 7 finalized RedMode cancellation reason labels.
 * Unrecognized or blank reasons map to 'Other reason' so the sum of all 7 reasons
 * always equals Total Cancellations.
 */
export function normalizeCancellationReason(raw?: string | null): FinalizedCancellationReason {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^cancel[\s:_-]*/i, '')
    .trim();

  if (!cleaned) return 'Other reason';

  // Exact (case-insensitive) match first
  const exact = FINALIZED_CANCELLATION_REASONS.find(
    (label) => label.toLowerCase() === cleaned.toLowerCase()
  );
  if (exact) return exact;

  const lower = cleaned.toLowerCase();

  // Numeric selection (1-7) matching the finalized order
  if (/^[1-7]$/.test(lower)) {
    const idx = Number(lower) - 1;
    if (FINALIZED_CANCELLATION_REASONS[idx]) return FINALIZED_CANCELLATION_REASONS[idx];
  }

  // 1. Product / Design issue
  if (
    lower.includes('product / design') ||
    lower.includes('product/design') ||
    lower.includes('design issue') ||
    lower.includes('product issue') ||
    lower.includes('quality') ||
    lower.includes('fabric') ||
    lower.includes('color') ||
    lower.includes('colour') ||
    lower.includes('style') ||
    lower.includes('look') ||
    lower.includes('size') ||
    lower.includes('fit') ||
    lower === 'reason_product_design'
  ) {
    return 'Product / Design issue';
  }

  // 2. Delivery time is too long
  if (
    lower.includes('delivery time') ||
    lower.includes('too long') ||
    lower.includes('late') ||
    lower.includes('delay') ||
    lower.includes('slow delivery') ||
    lower.includes('shipping time') ||
    lower.includes('delivery') ||
    lower === 'reason_delivery_time'
  ) {
    return 'Delivery time is too long';
  }

  // 3. Ordered by mistake
  if (
    lower.includes('mistake') ||
    lower.includes('accident') ||
    lower.includes('by error') ||
    lower.includes('wrong order') ||
    lower.includes('duplicate') ||
    lower === 'reason_mistake'
  ) {
    return 'Ordered by mistake';
  }

  // 4. No longer need the product
  if (
    lower.includes('no longer need') ||
    lower.includes('not needed') ||
    lower.includes("don't need") ||
    lower.includes('dont need') ||
    lower.includes('do not need') ||
    lower.includes('changed mind') ||
    lower.includes('change of mind') ||
    lower.includes('changed my mind') ||
    lower === 'reason_not_needed'
  ) {
    return 'No longer need the product';
  }

  // 5. Purchased elsewhere
  if (
    lower.includes('elsewhere') ||
    lower.includes('another store') ||
    lower.includes('other store') ||
    lower.includes('bought from') ||
    lower.includes('purchased from') ||
    lower.includes('found better') ||
    lower === 'reason_purchased_elsewhere'
  ) {
    return 'Purchased elsewhere';
  }

  // 6. Price is too high
  if (
    lower.includes('price') ||
    lower.includes('expensive') ||
    lower.includes('costly') ||
    lower.includes('budget') ||
    lower.includes('too high') ||
    lower.includes('cheaper') ||
    lower.includes('high cost') ||
    lower === 'reason_price'
  ) {
    return 'Price is too high';
  }

  // 7. Other reason (fallback)
  return 'Other reason';
}

export function isProductDesignIssueReason(raw?: string | null): boolean {
  return normalizeCancellationReason(raw) === PRODUCT_DESIGN_ISSUE_REASON;
}
