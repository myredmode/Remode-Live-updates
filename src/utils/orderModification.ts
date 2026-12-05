import { Order } from '../types';

const DISPATCHED_OR_FINAL_STATUSES = new Set([
  'picked up',
  'in transit',
  'shipped',
  'dispatched',
  'out for delivery',
  'delivered',
  'cancelled',
  'canceled',
  'expired',
  'return requested',
  'returned',
  'refunded',
]);

/**
 * Returns true ONLY if the parcel has NOT been dispatched / picked up yet
 * and is not cancelled, delivered, or returned.
 */
export function isOrderModifiableBeforeDispatch(
  order?: Order | null,
  liveDelhiveryIsPickedUp?: boolean
): boolean {
  if (!order) return false;
  if (liveDelhiveryIsPickedUp) return false;
  if (order.pickedUpAt || order.deliveredAt) return false;

  const primaryStatus = String(order.orderStatus || '').trim().toLowerCase();
  if (!primaryStatus) return true;
  if (DISPATCHED_OR_FINAL_STATUSES.has(primaryStatus)) return false;
  if (
    primaryStatus.includes('picked') ||
    primaryStatus.includes('transit') ||
    primaryStatus.includes('shipped') ||
    primaryStatus.includes('dispatched') ||
    primaryStatus.includes('delivered') ||
    primaryStatus.includes('cancel') ||
    primaryStatus.includes('return') ||
    primaryStatus.includes('refund')
  ) {
    return false;
  }

  const shipStatus = String(order.shipmozo?.status || order.shipment_status || '').trim().toLowerCase();
  if (
    shipStatus &&
    (shipStatus.includes('picked') ||
      shipStatus.includes('transit') ||
      shipStatus.includes('shipped') ||
      shipStatus.includes('dispatched') ||
      shipStatus.includes('out for delivery') ||
      shipStatus.includes('delivered'))
  ) {
    return false;
  }

  return true;
}

export function normalizeIndianPhone(val: string = ''): string {
  const digits = String(val || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) return digits.slice(2);
  return digits.slice(-10);
}
