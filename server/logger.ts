import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';

export type LogSeverity = 'DEBUG' | 'INFO' | 'WARNING' | 'ERROR' | 'CRITICAL';

const SENSITIVE_KEY_PATTERN =
  /(password|passcode|secret|token|authorization|cookie|signature|keysecret|apikey|api_key|webhooksecret|otp|mobile|phone|email|address|pincode|rawbody|payload)/i;

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 4) return '[truncated]';
  if (typeof value === 'string') {
    return value.length > 500 ? `${value.slice(0, 500)}...[truncated]` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      code: (value as any).code,
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = v ? '[REDACTED]' : '';
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function logStructured(
  severity: LogSeverity,
  event: string,
  context?: Record<string, unknown>
): void {
  const entry: Record<string, unknown> = {
    severity,
    timestamp: new Date().toISOString(),
    event,
    service: process.env.K_SERVICE || 'redmode-server',
    revision: process.env.K_REVISION || undefined,
  };
  if (context && typeof context === 'object') {
    const sanitized = sanitizeLogValue(context) as Record<string, unknown>;
    Object.assign(entry, sanitized);
  }
  const serialized = JSON.stringify(entry);
  if (severity === 'ERROR' || severity === 'CRITICAL') {
    console.error(serialized);
  } else if (severity === 'WARNING') {
    console.warn(serialized);
  } else {
    console.log(serialized);
  }
}

export function attachRequestLoggingMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const incomingId = String(
    req.headers['x-request-id'] || req.headers['x-cloud-trace-context'] || ''
  )
    .split('/')[0]
    .trim()
    .slice(0, 64);
  const requestId = incomingId || `req_${crypto.randomBytes(8).toString('hex')}`;
  (req as any).requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const startedAt = Date.now();
  res.on('finish', () => {
    const p = req.path || '/';
    // Skip noisy health probe logs unless returning non-2xx
    const isHealthProbe =
      p === '/health/live' ||
      p === '/health/ready' ||
      p === '/api/health' ||
      p === '/_healthz' ||
      p === '/healthz';
    if (isHealthProbe && res.statusCode < 400) return;

    const latencyMs = Date.now() - startedAt;
    if (res.statusCode >= 500) {
      logStructured('ERROR', 'http_request_error', {
        requestId,
        method: req.method,
        path: p,
        status: res.statusCode,
        latencyMs,
      });
    } else if (p.startsWith('/api/') || res.statusCode >= 400) {
      logStructured(res.statusCode >= 400 ? 'WARNING' : 'INFO', 'http_request', {
        requestId,
        method: req.method,
        path: p,
        status: res.statusCode,
        latencyMs,
      });
    }
  });

  next();
}
