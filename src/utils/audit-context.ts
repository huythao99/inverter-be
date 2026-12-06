import type { Request } from 'express';
import type { AuditSource } from '../models/audit-log.schema';

/** Who / where a change comes from. Passed from controllers to services. */
export interface AuditContext {
  source: AuditSource;
  actor?: string | null;
  actorLabel?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

/** Event name the services emit, AuditLogService stores it. */
export const AUDIT_EVENT = 'audit.record';

export interface AuditEvent {
  ctx: AuditContext;
  userId: string;
  deviceId: string;
  kind: 'inverter' | 'charger' | 'hybrid';
  action: 'settings' | 'schedule' | 'grid-tie' | 'command' | 'advanced';
  before: string | null;
  after: string | null;
}

function clientIp(req: Request): string | null {
  const real = req.headers['x-real-ip'];
  if (typeof real === 'string' && real) return real.slice(0, 64);
  const fwd = req.headers['x-forwarded-for'];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(',')[0]?.trim();
  return (
    (first || req.ip || req.socket?.remoteAddress || null)?.slice(0, 64) ?? null
  );
}

/**
 * Build the audit context of an HTTP request.
 * Without an explicit source: the Flutter app sends "Dart/..." as its
 * User-Agent, browsers "Mozilla/..." -> web; anything else = api.
 */
export function auditCtx(
  req: Request,
  opts: {
    source?: AuditSource;
    actor?: string | null;
    actorLabel?: string | null;
  } = {},
): AuditContext {
  const ua = (req.headers['user-agent'] ?? '').toString();
  let source = opts.source;
  if (!source) {
    if (/dart|okhttp|cfnetwork|flutter/i.test(ua)) source = 'app';
    else if (/mozilla/i.test(ua)) source = 'web';
    else source = 'api';
  }
  // Change made by a technician on a customer's device: req.user.uid is the
  // owner's, the audit names the technician.
  const tech = (
    req as Request & {
      user?: { technicianUid?: string; technicianEmail?: string | null };
    }
  ).user;
  if (tech?.technicianUid) {
    return {
      source,
      actor: tech.technicianUid,
      actorLabel:
        `Kỹ thuật viên: ${tech.technicianEmail ?? tech.technicianUid}`.slice(
          0,
          200,
        ),
      ip: clientIp(req),
      userAgent: ua ? ua.slice(0, 200) : null,
    };
  }
  return {
    source,
    actor: opts.actor ?? null,
    actorLabel: opts.actorLabel ?? null,
    ip: clientIp(req),
    userAgent: ua ? ua.slice(0, 200) : null,
  };
}

/** Audit before / after of the inverter schedule on / off switch ("ENABLED=1"). */
export const SCHEDULE_ENABLED_PREFIX = 'ENABLED=';
