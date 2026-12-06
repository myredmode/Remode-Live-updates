import {
  FINALIZED_CANCELLATION_REASONS,
  type FinalizedCancellationReason,
  normalizeCancellationReason,
} from '../src/utils/cancellationReasons.ts';

/**
 * REDMODE — Central WhatsApp Button Mapping, Payload Parser & Order-Resolution Service
 *
 * Single source of truth for:
 *  - Mapping visible Meta WhatsApp button labels & payloads to stable internal action IDs
 *  - Template purpose, category, interaction type, and available button metadata
 *  - Parsing real Meta webhook message structures (quick-reply button, interactive button_reply,
 *    interactive list_reply, text) using ONLY fields actually present in the payload
 *  - Strict 5-tier order resolution (context.id -> outbound WAMID -> payload Order ID -> single pending phone)
 *    with multi-order ambiguity protection and customer phone ownership verification
 */

export type WhatsAppInternalActionId =
  | 'confirm_order'
  | 'cancel_order'
  | 'reason_product_issue'
  | 'reason_delivery_time'
  | 'reason_ordered_by_mistake'
  | 'reason_no_longer_needed'
  | 'reason_purchased_elsewhere'
  | 'reason_price'
  | 'reason_other'
  | 'unknown';

export type WhatsAppInteractionType =
  | 'cod_confirmation'
  | 'cancel_reason'
  | 'transactional_notice'
  | 'catalogue_invitation'
  | 'inbound_response';

export interface ButtonMappingEntry {
  actionId: Exclude<WhatsAppInternalActionId, 'unknown'>;
  visibleLabel: string;
  interactionType: 'cod_confirmation' | 'cancel_reason';
  cancellationReason?: FinalizedCancellationReason;
  /** Verified payload prefixes/IDs and accepted text aliases (kept separate from visible label) */
  payloadKeys: string[];
  textAliases: string[];
}

export const WHATSAPP_BUTTON_MAPPINGS: readonly ButtonMappingEntry[] = [
  // COD Order Confirmation Buttons
  {
    actionId: 'confirm_order',
    visibleLabel: 'YES — Confirm Order',
    interactionType: 'cod_confirmation',
    payloadKeys: ['confirm_order', 'yes_confirm', 'yes'],
    textAliases: ['yes — confirm order', 'yes - confirm order', 'yes confirm order', 'yes', 'confirm order', 'confirm'],
  },
  {
    actionId: 'cancel_order',
    visibleLabel: 'CANCEL — Cancel Order',
    interactionType: 'cod_confirmation',
    payloadKeys: ['cancel_order', 'cancel'],
    textAliases: ['cancel — cancel order', 'cancel - cancel order', 'cancel cancel order', 'cancel order', 'cancel'],
  },
  // Exact 7 Finalized Cancellation Reason Buttons
  {
    actionId: 'reason_product_issue',
    visibleLabel: 'Product / Design issue',
    interactionType: 'cancel_reason',
    cancellationReason: 'Product / Design issue',
    payloadKeys: ['reason_product_issue', 'cancel_reason_product_issue'],
    textAliases: ['product / design issue', 'product/design issue', 'product or design issue', 'product issue', 'design issue'],
  },
  {
    actionId: 'reason_delivery_time',
    visibleLabel: 'Delivery time is too long',
    interactionType: 'cancel_reason',
    cancellationReason: 'Delivery time is too long',
    payloadKeys: ['reason_delivery_time', 'cancel_reason_delivery_time'],
    textAliases: ['delivery time is too long', 'delivery time too long', 'delivery too long', 'slow delivery'],
  },
  {
    actionId: 'reason_ordered_by_mistake',
    visibleLabel: 'Ordered by mistake',
    interactionType: 'cancel_reason',
    cancellationReason: 'Ordered by mistake',
    payloadKeys: ['reason_ordered_by_mistake', 'cancel_reason_ordered_by_mistake'],
    textAliases: ['ordered by mistake', 'order by mistake', 'accidental order'],
  },
  {
    actionId: 'reason_no_longer_needed',
    visibleLabel: 'No longer need the product',
    interactionType: 'cancel_reason',
    cancellationReason: 'No longer need the product',
    payloadKeys: ['reason_no_longer_needed', 'cancel_reason_no_longer_needed'],
    textAliases: ['no longer need the product', 'no longer needed', 'don\'t need anymore', 'changed my mind'],
  },
  {
    actionId: 'reason_purchased_elsewhere',
    visibleLabel: 'Purchased elsewhere',
    interactionType: 'cancel_reason',
    cancellationReason: 'Purchased elsewhere',
    payloadKeys: ['reason_purchased_elsewhere', 'cancel_reason_purchased_elsewhere'],
    textAliases: ['purchased elsewhere', 'bought elsewhere', 'ordered elsewhere'],
  },
  {
    actionId: 'reason_price',
    visibleLabel: 'Price is too high',
    interactionType: 'cancel_reason',
    cancellationReason: 'Price is too high',
    payloadKeys: ['reason_price', 'cancel_reason_price'],
    textAliases: ['price is too high', 'price too high', 'too expensive', 'found cheaper'],
  },
  {
    actionId: 'reason_other',
    visibleLabel: 'Other reason',
    interactionType: 'cancel_reason',
    cancellationReason: 'Other reason',
    payloadKeys: ['reason_other', 'cancel_reason_other'],
    textAliases: ['other reason', 'other'],
  },
] as const;

export const BUTTON_MAPPING_BY_ACTION_ID: Record<
  Exclude<WhatsAppInternalActionId, 'unknown'>,
  ButtonMappingEntry
> = Object.fromEntries(WHATSAPP_BUTTON_MAPPINGS.map((m) => [m.actionId, m])) as Record<
  Exclude<WhatsAppInternalActionId, 'unknown'>,
  ButtonMappingEntry
>;

export function getButtonsForInteraction(
  interactionType: WhatsAppInteractionType
): Array<{ actionId: string; label: string }> {
  if (interactionType !== 'cod_confirmation' && interactionType !== 'cancel_reason') {
    return [];
  }
  return WHATSAPP_BUTTON_MAPPINGS.filter((m) => m.interactionType === interactionType).map((m) => ({
    actionId: m.actionId,
    label: m.visibleLabel,
  }));
}

export function getTemplateMetadataForMessageType(messageType: string): {
  messagePurpose: string;
  templateCategory: 'Utility' | 'Marketing' | 'Session' | 'Inbound';
  interactionType: WhatsAppInteractionType;
  availableButtonMappings: Array<{ actionId: string; label: string }>;
} {
  switch (messageType) {
    case 'order_confirmation':
    case 'reminder_23h':
      return {
        messagePurpose:
          messageType === 'reminder_23h' ? 'COD Confirmation Reminder (23h)' : 'COD Order Confirmation',
        templateCategory: 'Utility',
        interactionType: 'cod_confirmation',
        availableButtonMappings: getButtonsForInteraction('cod_confirmation'),
      };
    case 'cancel_reason':
      return {
        messagePurpose: 'Cancellation Reason',
        templateCategory: 'Utility',
        interactionType: 'cancel_reason',
        availableButtonMappings: getButtonsForInteraction('cancel_reason'),
      };
    case 'order_confirmed':
      return {
        messagePurpose: 'Order Confirmed',
        templateCategory: 'Utility',
        interactionType: 'transactional_notice',
        availableButtonMappings: [],
      };
    case 'order_cancelled':
      return {
        messagePurpose: 'Order Cancellation Confirmed',
        templateCategory: 'Utility',
        interactionType: 'transactional_notice',
        availableButtonMappings: [],
      };
    case 'explore_catalogue':
      return {
        messagePurpose: 'Explore RedMode Catalogue',
        templateCategory: 'Marketing',
        interactionType: 'catalogue_invitation',
        availableButtonMappings: [{ actionId: 'open_whatsapp_catalogue', label: 'View Catalogue' }],
      };
    case 'prepaid_payment':
      return {
        messagePurpose: 'Prepaid Payment Received',
        templateCategory: 'Utility',
        interactionType: 'transactional_notice',
        availableButtonMappings: [],
      };
    case 'order_shipped':
      return {
        messagePurpose: 'Order Shipped',
        templateCategory: 'Utility',
        interactionType: 'transactional_notice',
        availableButtonMappings: [],
      };
    case 'order_delivered':
      return {
        messagePurpose: 'Order Delivered',
        templateCategory: 'Utility',
        interactionType: 'transactional_notice',
        availableButtonMappings: [],
      };
    case 'inbound_reply':
      return {
        messagePurpose: 'Customer WhatsApp Reply',
        templateCategory: 'Inbound',
        interactionType: 'inbound_response',
        availableButtonMappings: [],
      };
    default:
      return {
        messagePurpose: messageType,
        templateCategory: 'Session',
        interactionType: 'transactional_notice',
        availableButtonMappings: [],
      };
  }
}

export interface ExtractedInboundWhatsAppMessage {
  wamid: string;
  from: string;
  senderDigits: string;
  senderLast10: string;
  timestamp: string | null;
  messageType: string;
  /** Original outbound WhatsApp message ID returned by Meta in messages[].context.id */
  contextMessageId: string | null;
  /** Raw payload / reply ID strictly from actual Meta fields (button.payload, interactive.button_reply.id, interactive.list_reply.id) */
  rawPayload: string;
  /** Raw visible button text / title / message body strictly from actual Meta fields */
  rawText: string;
  /** Order ID explicitly embedded in payload (e.g., CONFIRM_ORDER::RM-123) or text */
  embeddedOrderId: string | null;
}

/**
 * Extracts ONLY fields actually present in Meta's webhook message object.
 * Never fabricates missing fields.
 */
export function extractInboundWhatsAppMessage(msg: any): ExtractedInboundWhatsAppMessage {
  const wamid = typeof msg?.id === 'string' ? msg.id.trim() : '';
  const from = typeof msg?.from === 'string' ? msg.from.trim() : '';
  const senderDigits = from.replace(/\D/g, '');
  const senderLast10 = senderDigits.slice(-10);
  const timestamp =
    msg?.timestamp !== undefined && msg?.timestamp !== null ? String(msg.timestamp).trim() : null;
  const messageType = typeof msg?.type === 'string' ? msg.type.trim().toLowerCase() : 'unknown';

  const contextMessageId =
    typeof msg?.context?.id === 'string' && msg.context.id.trim()
      ? msg.context.id.trim()
      : null;

  let rawPayload = '';
  let rawText = '';

  if (messageType === 'button' && msg?.button && typeof msg.button === 'object') {
    if (typeof msg.button.payload === 'string') rawPayload = msg.button.payload.trim();
    if (typeof msg.button.text === 'string') rawText = msg.button.text.trim();
  } else if (messageType === 'interactive' && msg?.interactive && typeof msg.interactive === 'object') {
    if (msg.interactive.button_reply && typeof msg.interactive.button_reply === 'object') {
      if (typeof msg.interactive.button_reply.id === 'string') {
        rawPayload = msg.interactive.button_reply.id.trim();
      }
      if (typeof msg.interactive.button_reply.title === 'string') {
        rawText = msg.interactive.button_reply.title.trim();
      }
    } else if (msg.interactive.list_reply && typeof msg.interactive.list_reply === 'object') {
      if (typeof msg.interactive.list_reply.id === 'string') {
        rawPayload = msg.interactive.list_reply.id.trim();
      }
      if (typeof msg.interactive.list_reply.title === 'string') {
        rawText = msg.interactive.list_reply.title.trim();
      }
    }
  } else if (messageType === 'text' && msg?.text && typeof msg.text === 'object') {
    if (typeof msg.text.body === 'string') rawText = msg.text.body.trim();
  } else {
    // Defensive fallback if Meta sends button/interactive fields without standard type string
    if (typeof msg?.button?.payload === 'string') rawPayload = msg.button.payload.trim();
    if (typeof msg?.button?.text === 'string') rawText = msg.button.text.trim();
    if (!rawPayload && typeof msg?.interactive?.button_reply?.id === 'string') {
      rawPayload = msg.interactive.button_reply.id.trim();
    }
    if (!rawText && typeof msg?.interactive?.button_reply?.title === 'string') {
      rawText = msg.interactive.button_reply.title.trim();
    }
    if (!rawPayload && typeof msg?.interactive?.list_reply?.id === 'string') {
      rawPayload = msg.interactive.list_reply.id.trim();
    }
    if (!rawText && typeof msg?.interactive?.list_reply?.title === 'string') {
      rawText = msg.interactive.list_reply.title.trim();
    }
    if (!rawText && typeof msg?.text?.body === 'string') {
      rawText = msg.text.body.trim();
    }
  }

  let embeddedOrderId: string | null = null;
  if (rawPayload) {
    const structuredPayloadMatch = rawPayload.match(/^[A-Za-z0-9_]+::\s*([^\s]+)$/);
    if (structuredPayloadMatch && structuredPayloadMatch[1]) {
      embeddedOrderId = structuredPayloadMatch[1].trim();
    }
  }
  if (!embeddedOrderId && rawText) {
    const textOrderMatch = rawText.match(/(#[A-Za-z0-9_-]{3,}|RM-[A-Za-z0-9_-]{3,})/i);
    if (textOrderMatch && textOrderMatch[1]) {
      embeddedOrderId = textOrderMatch[1].trim();
    }
  }

  return {
    wamid,
    from,
    senderDigits,
    senderLast10,
    timestamp,
    messageType,
    contextMessageId,
    rawPayload,
    rawText,
    embeddedOrderId,
  };
}

export interface ResolvedWhatsAppButtonAction {
  actionId: WhatsAppInternalActionId;
  legacyAction: 'YES' | 'CANCEL' | 'CANCEL_REASON' | 'OTHER';
  cancellationReason?: FinalizedCancellationReason;
  matchedVia: 'payload_id' | 'exact_label' | 'alias_in_context' | 'unmatched';
}

function normalizeTextForCompare(input: string): string {
  return String(input || '')
    .trim()
    .toLowerCase()
    .replace(/[—–]+/g, '-')
    .replace(/\s+/g, ' ');
}

/**
 * Resolves an extracted inbound Meta message to a stable internal action ID,
 * prioritizing verified payload IDs first, then exact visible button text
 * interpreted within the original outbound interaction context.
 */
export function resolveButtonAction(
  extracted: ExtractedInboundWhatsAppMessage,
  contextInteractionType?: WhatsAppInteractionType | null
): ResolvedWhatsAppButtonAction {
  const payloadBase = extracted.rawPayload.split('::')[0].trim().toLowerCase();
  const normText = normalizeTextForCompare(extracted.rawText);
  const normPayloadAsText = normalizeTextForCompare(extracted.rawPayload);

  // 1. Match explicit structured payload keys first (highest confidence)
  if (payloadBase) {
    for (const entry of WHATSAPP_BUTTON_MAPPINGS) {
      if (entry.payloadKeys.includes(payloadBase)) {
        return {
          actionId: entry.actionId,
          legacyAction:
            entry.actionId === 'confirm_order'
              ? 'YES'
              : entry.actionId === 'cancel_order'
              ? 'CANCEL'
              : 'CANCEL_REASON',
          cancellationReason: entry.cancellationReason,
          matchedVia: 'payload_id',
        };
      }
    }
  }

  // 2. Match exact visible customer-facing button labels (with optional context preference)
  const candidates = contextInteractionType
    ? [
        ...WHATSAPP_BUTTON_MAPPINGS.filter((m) => m.interactionType === contextInteractionType),
        ...WHATSAPP_BUTTON_MAPPINGS.filter((m) => m.interactionType !== contextInteractionType),
      ]
    : [...WHATSAPP_BUTTON_MAPPINGS];

  for (const entry of candidates) {
    const normLabel = normalizeTextForCompare(entry.visibleLabel);
    if (normText === normLabel || normPayloadAsText === normLabel) {
      return {
        actionId: entry.actionId,
        legacyAction:
          entry.actionId === 'confirm_order'
            ? 'YES'
            : entry.actionId === 'cancel_order'
            ? 'CANCEL'
            : 'CANCEL_REASON',
        cancellationReason: entry.cancellationReason,
        matchedVia: 'exact_label',
      };
    }
  }

  // 3. Match known safe aliases (e.g. "YES", "CANCEL", "YES #RM-123", "Product/Design issue")
  const textWithoutOrderId = normText
    .replace(/(#[a-z0-9_-]{3,}|rm-[a-z0-9_-]{3,})/gi, '')
    .trim();

  for (const entry of candidates) {
    if (
      entry.textAliases.includes(normText) ||
      entry.textAliases.includes(textWithoutOrderId) ||
      entry.textAliases.includes(normPayloadAsText)
    ) {
      return {
        actionId: entry.actionId,
        legacyAction:
          entry.actionId === 'confirm_order'
            ? 'YES'
            : entry.actionId === 'cancel_order'
            ? 'CANCEL'
            : 'CANCEL_REASON',
        cancellationReason: entry.cancellationReason,
        matchedVia: 'alias_in_context',
      };
    }
  }

  // 4. Context-specific fallback ONLY for finalized cancellation reasons if button wording slightly drifted
  if (contextInteractionType === 'cancel_reason' && normText) {
    for (const exactReason of FINALIZED_CANCELLATION_REASONS) {
      if (normText.includes(normalizeTextForCompare(exactReason))) {
        const mapped = WHATSAPP_BUTTON_MAPPINGS.find((m) => m.cancellationReason === exactReason);
        if (mapped) {
          return {
            actionId: mapped.actionId,
            legacyAction: 'CANCEL_REASON',
            cancellationReason: mapped.cancellationReason,
            matchedVia: 'alias_in_context',
          };
        }
      }
    }
  }

  // Never guess a destructive action on unknown button text
  return {
    actionId: 'unknown',
    legacyAction: 'OTHER',
    matchedVia: 'unmatched',
  };
}

export interface OutboundLogLookupRecord {
  id: string;
  wamid?: string;
  orderId: string;
  customerPhone: string;
  messageType: string;
  direction: 'outbound' | 'inbound';
  interactionType?: WhatsAppInteractionType;
  templateName?: string;
  sentAt: string;
}

export type OrderResolutionMethod =
  | 'context_wamid'
  | 'order_wamid'
  | 'button_payload'
  | 'single_pending_phone'
  | 'ambiguous_multiple_orders'
  | 'customer_phone_mismatch'
  | 'unmatched';

export interface OrderResolutionResult {
  order: any | null;
  matchedOutboundLog: OutboundLogLookupRecord | null;
  contextInteractionType: WhatsAppInteractionType | null;
  resolutionMethod: OrderResolutionMethod;
  candidateOrderIds?: string[];
  warningReason?: string;
}

function normalizeOrderId(id?: string | null): string {
  return String(id || '').trim().replace(/^#/, '').toUpperCase();
}

function getOrderPhoneLast10(order: any): string {
  return String(order?.customer?.mobile || order?.customer?.phone || '')
    .replace(/\D/g, '')
    .slice(-10);
}

export function isOrderUpcomingPending(order: any): boolean {
  const rawSt = String(order?.orderStatus || '').toLowerCase();
  const isTerminal =
    rawSt.includes('cancel') ||
    rawSt.includes('expire') ||
    rawSt === 'confirmed' ||
    rawSt === 'rtd' ||
    rawSt.includes('ready to') ||
    rawSt.includes('transit') ||
    rawSt.includes('shipped') ||
    rawSt.includes('deliver') ||
    rawSt === 'completed';
  return !isTerminal && order?.customerConfirmed !== true;
}

/**
 * Resolves an incoming customer reply to the exact RedMode order using strict priority:
 *  1. messages[].context.id -> stored outbound WhatsApp log wamid -> orderId
 *  2. messages[].context.id -> stored wamid on order record (whatsappMessageId / whatsappCancelReasonMessageId)
 *  3. Explicit orderId embedded in button payload (CONFIRM_ORDER::<id>, CANCEL_ORDER::<id>)
 *  4. Customer phone number ONLY when strictly ONE valid pending interaction/order exists.
 *     If multiple pending orders exist and context/payload is absent -> NEVER guess! Return ambiguous_multiple_orders.
 *
 * Always validates that the resolved order belongs to the sending WhatsApp phone number.
 */
export function resolveOrderForInboundMessage(params: {
  extracted: ExtractedInboundWhatsAppMessage;
  orders: any[];
  outboundLogs: OutboundLogLookupRecord[];
}): OrderResolutionResult {
  const { extracted, orders, outboundLogs } = params;
  const sender10 = extracted.senderLast10;

  const verifyOwnership = (
    order: any,
    method: OrderResolutionMethod,
    matchedLog: OutboundLogLookupRecord | null,
    interactionType: WhatsAppInteractionType | null
  ): OrderResolutionResult => {
    const orderPhone10 = getOrderPhoneLast10(order);
    if (sender10.length === 10 && orderPhone10.length === 10 && sender10 !== orderPhone10) {
      return {
        order: null,
        matchedOutboundLog: matchedLog,
        contextInteractionType: interactionType,
        resolutionMethod: 'customer_phone_mismatch',
        candidateOrderIds: [String(order.id)],
        warningReason: `Sender phone (***${sender10.slice(-4)}) does not match owner of order ${order.id}.`,
      };
    }
    return {
      order,
      matchedOutboundLog: matchedLog,
      contextInteractionType: interactionType,
      resolutionMethod: method,
    };
  };

  // PRIORITY 1: Exact Meta context.id -> Outbound WhatsApp Log wamid -> Order
  if (extracted.contextMessageId) {
    const matchedLog =
      outboundLogs.find(
        (l) => l.direction === 'outbound' && l.wamid && l.wamid === extracted.contextMessageId
      ) || null;

    if (matchedLog && matchedLog.orderId && matchedLog.orderId !== 'UNKNOWN') {
      const targetNorm = normalizeOrderId(matchedLog.orderId);
      const order = orders.find((o) => normalizeOrderId(o?.id) === targetNorm) || null;
      const inferredInteraction: WhatsAppInteractionType =
        matchedLog.interactionType ||
        getTemplateMetadataForMessageType(matchedLog.messageType).interactionType;
      if (order) {
        return verifyOwnership(order, 'context_wamid', matchedLog, inferredInteraction);
      }
    }

    // PRIORITY 2: Exact Meta context.id -> Stored outbound WAMID directly on Order record
    const orderByWamid =
      orders.find(
        (o) =>
          (o?.whatsappMessageId && o.whatsappMessageId === extracted.contextMessageId) ||
          (o?.whatsappCancelReasonMessageId && o.whatsappCancelReasonMessageId === extracted.contextMessageId) ||
          (o?.whatsappReminderMessageId && o.whatsappReminderMessageId === extracted.contextMessageId)
      ) || null;

    if (orderByWamid) {
      const interactionType: WhatsAppInteractionType =
        orderByWamid.whatsappCancelReasonMessageId === extracted.contextMessageId
          ? 'cancel_reason'
          : 'cod_confirmation';
      return verifyOwnership(orderByWamid, 'order_wamid', matchedLog, interactionType);
    }
  }

  // PRIORITY 3: Explicit Order ID returned in button payload (e.g., CONFIRM_ORDER::RM-101)
  if (extracted.embeddedOrderId) {
    const targetNorm = normalizeOrderId(extracted.embeddedOrderId);
    const orderByPayload = orders.find((o) => normalizeOrderId(o?.id) === targetNorm) || null;
    if (orderByPayload) {
      const interactionType: WhatsAppInteractionType = orderByPayload.whatsappCancelReasonRequestedAt
        ? 'cancel_reason'
        : 'cod_confirmation';
      return verifyOwnership(orderByPayload, 'button_payload', null, interactionType);
    }
  }

  // PRIORITY 4: Customer phone + strictly ONE valid pending interaction (NEVER guess across multiple orders!)
  if (sender10.length === 10) {
    const pendingForPhone = orders.filter(
      (o) => getOrderPhoneLast10(o) === sender10 && isOrderUpcomingPending(o)
    );

    if (pendingForPhone.length === 1) {
      const onlyOrder = pendingForPhone[0];
      const interactionType: WhatsAppInteractionType = onlyOrder.whatsappCancelReasonRequestedAt
        ? 'cancel_reason'
        : 'cod_confirmation';
      return {
        order: onlyOrder,
        matchedOutboundLog: null,
        contextInteractionType: interactionType,
        resolutionMethod: 'single_pending_phone',
      };
    }

    if (pendingForPhone.length > 1) {
      // Check if strictly ONE of the pending orders is actively awaiting a cancel reason AND the reply is a cancel reason
      const awaitingCancel = pendingForPhone.filter((o) => Boolean(o.whatsappCancelReasonRequestedAt));
      const preliminaryAction = resolveButtonAction(extracted, 'cancel_reason');
      if (awaitingCancel.length === 1 && preliminaryAction.legacyAction === 'CANCEL_REASON') {
        return {
          order: awaitingCancel[0],
          matchedOutboundLog: null,
          contextInteractionType: 'cancel_reason',
          resolutionMethod: 'single_pending_phone',
        };
      }

      return {
        order: null,
        matchedOutboundLog: null,
        contextInteractionType: null,
        resolutionMethod: 'ambiguous_multiple_orders',
        candidateOrderIds: pendingForPhone.map((o) => String(o.id)),
        warningReason: `Customer has ${pendingForPhone.length} pending orders (${pendingForPhone
          .map((o) => o.id)
          .join(', ')}) and no context.id or order payload was provided. Refusing to guess.`,
      };
    }

    // Check if sender replied to an already-processed (confirmed/cancelled/completed) single recent order so we can log ignored_state clearly
    const allForPhone = orders.filter((o) => getOrderPhoneLast10(o) === sender10);
    if (allForPhone.length === 1) {
      return {
        order: allForPhone[0],
        matchedOutboundLog: null,
        contextInteractionType: null,
        resolutionMethod: 'single_pending_phone',
      };
    }
  }

  return {
    order: null,
    matchedOutboundLog: null,
    contextInteractionType: null,
    resolutionMethod: 'unmatched',
    warningReason: extracted.contextMessageId
      ? `No order found for context.id=${extracted.contextMessageId} or sender phone.`
      : 'No matching pending order found for incoming WhatsApp message.',
  };
}

/**
 * Checks whether an order's COD confirmation / cancellation interaction has expired (>48h deadline).
 */
export function isWhatsAppInteractionExpired(order: any, nowMs: number = Date.now()): boolean {
  if (!order) return true;
  if (order.isExpired === true) return true;
  const deadlineRaw = order.confirmationDeadlineAt;
  if (deadlineRaw) {
    const deadlineMs = new Date(deadlineRaw).getTime();
    if (Number.isFinite(deadlineMs) && nowMs > deadlineMs && order.codCustomerApproved !== true) {
      return true;
    }
  }
  return false;
}

export { normalizeCancellationReason };
