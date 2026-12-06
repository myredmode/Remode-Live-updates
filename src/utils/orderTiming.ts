import { Order } from '../types';

export interface OrderBatchStatus {
  batchType: 'NEXT_DAY_DISPATCH' | 'AWAITING_CONFIRMATION' | 'NIGHT_POST_CUTOFF' | 'EXPIRED';
  badgeLabel: string;
  badgeClass: string;
  description: string;
  isEligibleForNextDay: boolean;
  orderTimeFormatted: string;
  isPost9Pm: boolean;
  scheduledMessageText: string;
  hoursElapsed: number;
  is23hWindowEligible: boolean; // 23 hours passed since msg without reply
  is24hExpired: boolean; // 24+ hours passed without customer reply -> Auto-Cancelled (Expired)
}

/**
 * Evaluates display batch metadata for an order under RedMode's immediate 24/7 COD workflow:
 * - Initial COD confirmation (`redmode_cod_confirmation`) is sent immediately on order placement (24/7).
 * - 23-hour reminder (`redmode_order_reminder_23h`) is measured strictly from `order.createdAt`.
 * - 26-hour manual follow-up flag and 8:00 AM IST Confirmed batch are managed by the backend scheduler.
 */
export function getOrderBatchStatus(order: Order): OrderBatchStatus {
  const dateObj = new Date(order.createdAt || Date.now());

  const timeFormatted = dateObj.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  const isConfirmed =
    order.customerConfirmed ||
    order.codCustomerApproved === true ||
    order.codVerificationStatus === 'CONFIRMED' ||
    order.orderStatus === 'Confirmed' ||
    order.orderStatus === 'Shipped' ||
    order.orderStatus === 'SHIPPED' ||
    order.orderStatus === 'Delivered' ||
    order.orderStatus === 'DELIVERED';

  const isCancelled =
    order.orderStatus === 'Cancelled' ||
    (order.orderStatus as any) === 'CANCELLED' ||
    order.codVerificationStatus === 'REJECTED';

  const hasCancelInteraction = Boolean(order.whatsappCancelReasonRequestedAt);

  // Measure hours elapsed strictly from the successful order creation timestamp
  const refTime = dateObj.getTime();
  const now = Date.now();
  const hoursElapsed = Math.max(0, (now - refTime) / (1000 * 60 * 60));

  const isExplicitExpired = order.orderStatus === 'Expired' || order.isExpired === true;
  const is24hExpired = !isConfirmed && !isCancelled && isExplicitExpired;
  const is23hWindowEligible =
    !isConfirmed &&
    !isCancelled &&
    !hasCancelInteraction &&
    !is24hExpired &&
    hoursElapsed >= 23 &&
    !order.reminder23hSent;

  if (is24hExpired) {
    return {
      batchType: 'EXPIRED',
      badgeLabel: 'Expired',
      badgeClass: 'bg-slate-100 text-slate-700 border-slate-300',
      description: 'Marked as Expired by backend lifecycle rules.',
      isEligibleForNextDay: false,
      orderTimeFormatted: timeFormatted,
      isPost9Pm: false,
      scheduledMessageText: 'Order marked as Expired.',
      hoursElapsed: Math.round(hoursElapsed * 10) / 10,
      is23hWindowEligible: false,
      is24hExpired: true,
    };
  }

  if (isConfirmed) {
    return {
      batchType: 'NEXT_DAY_DISPATCH',
      badgeLabel: 'Confirmed (8:00 AM IST Batch)',
      badgeClass: 'bg-emerald-100 text-emerald-900 border-emerald-300',
      description: `Order placed at ${timeFormatted} & approved. Moves to Confirmed in the next 8:00 AM IST batch.`,
      isEligibleForNextDay: true,
      orderTimeFormatted: timeFormatted,
      isPost9Pm: false,
      scheduledMessageText: 'Customer confirmed. Eligible for the 8:00 AM IST confirmation batch.',
      hoursElapsed: Math.round(hoursElapsed * 10) / 10,
      is23hWindowEligible: false,
      is24hExpired: false,
    };
  }

  return {
    batchType: 'AWAITING_CONFIRMATION',
    badgeLabel: order.needsManualFollowUp
      ? 'Manual Follow-Up Needed (26h+)'
      : 'Awaiting Customer Reply (YES / CANCEL)',
    badgeClass: order.needsManualFollowUp
      ? 'bg-rose-100 text-rose-900 border-rose-300'
      : 'bg-amber-100 text-amber-900 border-amber-300',
    description: order.needsManualFollowUp
      ? `Placed at ${timeFormatted}. No customer reply after 26 hours — flagged for manual admin follow-up.`
      : `Placed at ${timeFormatted}. Confirmation WhatsApp sent immediately; 23h reminder fires automatically if unanswered.`,
    isEligibleForNextDay: false,
    orderTimeFormatted: timeFormatted,
    isPost9Pm: false,
    scheduledMessageText: 'Immediate 24/7 confirmation sent on order placement.',
    hoursElapsed: Math.round(hoursElapsed * 10) / 10,
    is23hWindowEligible,
    is24hExpired: false,
  };
}

/**
 * Formats standard WhatsApp utility templates strictly adhering to Meta API ₹0.22 cost limit
 */
export function getMetaWhatsAppTemplates(order: Order) {
  const customerName = order.customer?.name || 'Customer';
  const orderNo = order.id.replace(/[^a-zA-Z0-9]/g, '').slice(-6).toUpperCase();
  const total = order.total.toLocaleString('en-IN');
  const paymentMode = order.paymentMode || 'COD';
  const awb = order.awb_number || '148920194812';
  const trackingUrl = `https://www.delhivery.com/track/package/${awb}`;

  return {
    // 1. Order Confirmation Request (Sent immediately 24/7 on COD order creation)
    confirmation: `Namaste *${customerName}* ji! ✨

Aapka RedMode order *#${orderNo}* receive ho gaya hai!

💰 *Amount to Pay:* ₹${total} (${paymentMode})
📍 *Delivery Address:* ${order.customer?.city || 'Meerut'}, ${order.customer?.pincode || '250002'}

⚠️ *Important:* Hamara Delhivery Express dispatch batch nikal raha hai. 
Kripya apna order confirm karne ke liye is message ka reply karein:

👉 Reply: *YES* (Order confirm karein)
👉 Reply: *CANCEL* (Order cancel karein)`,

    // 2. 23-Hour Gentle Reminder (Sent 23 hours after order placement if no YES/CANCEL response)
    reminder23h: `Namaste *${customerName}* ji! ⏳

Aapka RedMode order *#${orderNo}* (₹${total}) hamare warehouse me confirmation ke liye pending hai.

Agar aap ye order mangwana chahte hain, to kripya abhi confirm ya cancel select karein:
👉 *YES – Confirm Order*
👉 *CANCEL – Cancel Order*

Dhanyawad! Team RedMode`,

    // 2.1 Confirmation Acknowledgment (Sent right when customer replies YES - ₹0.00 inside free 24h conversation window)
    orderConfirmedAck: `Namaste *${customerName}* ji! 🎉✨

Aapka RedMode order *#${orderNo}* successfully CONFIRMED ho gaya hai!

📋 *Order ID:* #${orderNo}
💰 *Total Amount:* ₹${total} (${paymentMode})
📦 *Status:* Confirmed & Packing for Delhivery Handover

Hamari warehouse team aapka parcel safe packaging me pack kar rahi hai. Jaise hi Delhivery courier partner parcel pickup karega, aapko live tracking AWB link bhej diya jayega.

Dhanyawad! Team RedMode`,

    // 3. Dispatched & Live Tracking Link on Label Download (FREE within 24-hr customer reply window: ₹0.00)
    tracking: `Namaste *${customerName}* ji! 🚚✨

Khushkhabri! Your order has been dispatched! 📦

📋 *Order ID:* #${orderNo}
🏷️ *AWB Number:* ${awb}
🚚 *Courier Partner:* Delhivery Express
💰 *Amount:* ₹${total} (${paymentMode})

Track your order here:
🔗 ${trackingUrl}

Aapka parcel safe packaging ke saath nikal chuka hai aur jald deliver hoga.
Dhanyawad! Team RedMode`,

    // 4. Delivered & Review Us (Meta Utility/Marketing Template ~₹0.11)
    deliveredReview: `Namaste *${customerName}* ji! 🌸

Aapka RedMode order *#${orderNo}* deliver ho gaya hai. 
Humein poori ummeed hai aapko hamara fabric, design aur fitting pasand aayi hogi!

⭐ *Aapka Review Hamare Liye Bahut Keemti Hai:*
Kripya humein 5-Star rating aur apna feedback share karein:
👉 https://myredmode.com/reviews

🎁 *Special Gift:* Apne agle order par Flat 15% OFF ke liye coupon use karein: *REDMODE15*

Shukriya, Team RedMode`,
  };
}
