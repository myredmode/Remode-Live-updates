import { getAdminAuthHeaders, getAdminSessionToken } from './authSession';

export interface AuditLogPayload {
  id: string;
  adminId: string;
  adminName: string;
  role: string;
  action: string;
  entity: 'Product' | 'User' | 'Settings' | 'Order' | 'Inventory' | 'Shipment' | 'Coupon' | 'Customer' | 'Security' | 'Return';
  entityId: string;
  oldValue?: string;
  newValue?: string;
  metadata?: Record<string, any>;
  timestamp: string;
  createdAt: string;
}

/**
 * Log a critical admin action through the authenticated Express backend API,
 * which persists to Cloud Firestore via Firebase Admin SDK.
 */
export async function recordFirestoreAuditLog(
  action: string,
  entity: AuditLogPayload['entity'],
  entityId: string,
  options?: {
    adminId?: string;
    adminName?: string;
    role?: string;
    oldValue?: string;
    newValue?: string;
    metadata?: Record<string, any>;
  }
): Promise<AuditLogPayload> {
  const timestamp = new Date().toISOString();
  const logId = `aud_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

  const payload: AuditLogPayload = {
    id: logId,
    adminId: options?.adminId || 'admin-super-1',
    adminName: options?.adminName || 'Admin',
    role: options?.role || 'Super Admin',
    action,
    entity,
    entityId: entityId || 'global',
    oldValue: options?.oldValue || '',
    newValue: options?.newValue || '',
    metadata: options?.metadata || {},
    timestamp,
    createdAt: timestamp,
  };

  try {
    const token = getAdminSessionToken();
    if (token) {
      await fetch('/api/admin/audit-logs', {
        method: 'POST',
        headers: getAdminAuthHeaders(true),
        credentials: 'include',
        body: JSON.stringify(payload),
      });
    }
  } catch (error) {
    console.debug('Server AuditLog recording skipped/offline:', error);
  }

  return payload;
}
