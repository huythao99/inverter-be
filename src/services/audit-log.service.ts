import { HYBRID_ADV_KEYS } from '../constants/hybrid.constants';
import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { OnEvent } from '@nestjs/event-emitter';
import { Model } from 'mongoose';
import { AuditLog, AuditLogDocument } from '../models/audit-log.schema';
import {
  AUDIT_EVENT,
  AuditEvent,
  SCHEDULE_ENABLED_PREFIX,
} from '../utils/audit-context';
import {
  BLACKLIST_OFF_VALUE,
  GRID_TIE_OFF_VALUE,
} from '../constants/grid-tie.constants';
import { decodeChargerValue } from '../utils/charger-value.util';

export interface AuditLogRow {
  _id: string;
  deviceId: string;
  kind: string;
  action: string;
  source: string;
  actor: string | null;
  actorLabel: string | null;
  summary: string;
  before: string | null;
  after: string | null;
  createdAt: Date;
  ip?: string | null;
  userAgent?: string | null;
}

const vn = (n: number, d = 0) =>
  n.toLocaleString('vi-VN', {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  });

/** "XXXXYYYY..." -> vBatt (V) / pMax (W); special command values by name. */
function describeInverterValue(v: string | null): string {
  if (!v) return 'chưa có';
  if (v === GRID_TIE_OFF_VALUE) return 'lệnh TẮT hoà lưới';
  if (v === BLACKLIST_OFF_VALUE) return 'lệnh khoá (blacklist)';
  if (!/^\d{8}/.test(v)) return v;
  const vBatt = parseInt(v.slice(0, 4), 10) / 100;
  const pMax = parseInt(v.slice(4, 8), 10) - 1000;
  return `${vn(vBatt, 2)} V / ${vn(pMax)} W`;
}

function inverterSettingsSummary(before: string | null, after: string | null) {
  if (!before || !/^\d{8}/.test(before) || !/^\d{8}/.test(after ?? '')) {
    return `${describeInverterValue(before)} → ${describeInverterValue(after)}`;
  }
  const parts: string[] = [];
  const b1 = parseInt(before.slice(0, 4), 10) / 100;
  const a1 = parseInt(after!.slice(0, 4), 10) / 100;
  const b2 = parseInt(before.slice(4, 8), 10) - 1000;
  const a2 = parseInt(after!.slice(4, 8), 10) - 1000;
  if (b1 !== a1) parts.push(`Ngưỡng điện áp pin ${vn(b1, 2)} → ${vn(a1, 2)} V`);
  if (b2 !== a2) parts.push(`Công suất xả tối đa ${vn(b2)} → ${vn(a2)} W`);
  if (!parts.length) {
    return `${describeInverterValue(before)} → ${describeInverterValue(after)}`;
  }
  return parts.join('; ');
}

/** UTC "HH:MM" -> GMT+7 "HH:MM". */
function toLocal(t?: string): string {
  if (!t) return '--:--';
  const [h, m] = t.split(':').map((x) => parseInt(x, 10));
  if (Number.isNaN(h) || Number.isNaN(m)) return t;
  return `${String((h + 7) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function parseSchedule(s: string | null): string[] {
  if (!s) return [];
  return s
    .split('#')
    .filter(Boolean)
    .map((slot) => {
      const p: Record<string, string> = {};
      for (const kv of slot.split('&')) {
        const i = kv.indexOf('=');
        if (i > 0) p[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return `${toLocal(p.start)}–${toLocal(p.end)} ${describeInverterValue(p.value ?? null)}`;
    });
}

function scheduleSummary(before: string | null, after: string | null) {
  const b = parseSchedule(before);
  const a = parseSchedule(after);
  if (!a.length) return 'Xoá hết khung giờ';
  if (b.length === a.length) {
    const changed = a
      .map((slot, i) =>
        slot !== b[i] ? `Khung ${i + 1}: ${b[i]} → ${slot}` : null,
      )
      .filter(Boolean);
    if (changed.length) return changed.join('; ');
  }
  return `${a.length} khung giờ: ${a.join('; ')}`;
}

function chargerSummary(before: string | null, after: string | null) {
  const d = (v: string | null) => {
    const x = v ? decodeChargerValue(v) : null;
    return x ? `${vn(x.vbat, 1)} V / ${vn(x.ibat, 1)} A` : (v ?? 'chưa có');
  };
  return `${d(before)} → ${d(after)}`;
}

const HYBRID_LABEL: Record<string, [string, string]> = {
  MODE: ['Chế độ', ''],
  PCHG: ['CS sạc pin', 'W'],
  PEXP: ['CS đẩy lưới', 'W'],
  PIMP: ['CS nhận lưới', 'W'],
  VEXP: ['Mức giữ áp pin (hòa lưới)', 'V'],
  VCUT: ['Pin ngắt xả', 'V'],
  VRES: ['Pin chạy lại', 'V'],
  PMAX: ['CS tối đa', 'W'],
  PCMAX: ['CS sạc tối đa', 'W'],
  PMAXOG: ['CS tối đa khi độc lập', 'W'],
};
const HYBRID_MODE_LABEL: Record<string, string> = {
  OFF: 'Tắt',
  OFFGRID: 'Độc lập',
  LOAD: 'Bám tải',
  CHG: 'Sạc từ lưới',
  EXPORT: 'Đẩy lưới',
  ACCOUPLE: 'Sạc điện dư',
  LOADACC: 'Bám tải + sạc dư',
  LOADHOLD: 'Bám tải + sạc bù khi pin yếu',
};
const HYBRID_CMD_LABEL: Record<string, string> = {
  FAULT_RST: 'Xóa lỗi',
  STOP: 'Dừng máy',
  RUN: 'Chạy máy',
  SAVE: 'Lưu cài đặt vào máy',
  LFMEAS: 'Đo điện cảm rò Lf',
  POWERON: 'Bật máy (sau khi tắt bằng nút trên máy)',
};

function hybridSettingsSummary(before: string | null, after: string | null) {
  const parse = (v: string | null) =>
    Object.fromEntries(
      (v ?? '')
        .split(',')
        .map((it) => it.split('='))
        .filter((kv) => kv.length === 2 && kv[0]),
    ) as Record<string, string>;
  const a = parse(before);
  const b = parse(after);
  const fmt = (k: string, v: string | undefined) => {
    if (v === undefined) return '—';
    if (k === 'MODE') return HYBRID_MODE_LABEL[v] ?? v;
    return `${v} ${HYBRID_LABEL[k]?.[1] ?? ''}`.trim();
  };
  const changed = Object.keys(HYBRID_LABEL)
    .filter((k) => a[k] !== b[k])
    .map((k) => `${HYBRID_LABEL[k][0]}: ${fmt(k, a[k])} → ${fmt(k, b[k])}`);
  return changed.length ? changed.join('; ') : 'Không đổi';
}

/** "VCV=55.0,FHZ=60" -> "Cài đặt nâng cao: Áp sạc 55.0 V; Tần số 60 Hz". */
function hybridAdvSummary(after: string | null) {
  const parts = (after ?? '')
    .split(',')
    .map((it) => it.split('='))
    .filter((kv) => kv.length === 2 && kv[0])
    .map(([k, v]) => {
      const d = HYBRID_ADV_KEYS[k];
      if (k === 'FACT') return 'Khôi phục cài đặt gốc';
      return d ? `${d.label} ${v} ${d.unit}`.trim() : `${k}=${v}`;
    });
  return `Cài đặt nâng cao: ${parts.join('; ') || '—'}`;
}

export function buildAuditSummary(
  e: Pick<AuditEvent, 'kind' | 'action' | 'before' | 'after'>,
): string {
  if (e.action === 'grid-tie') {
    return e.after === '1' ? 'Tắt hoà lưới' : 'Bật hoà lưới';
  }
  if (e.kind === 'hybrid') {
    if (e.action === 'advanced') return hybridAdvSummary(e.after);
    // Hourly schedule (§14): already a readable line.
    if (e.action === 'schedule') return e.after ?? 'Lịch theo giờ';
    if (e.action === 'command') {
      const hw = /^HWTEST (\d+)$/.exec(e.after ?? '');
      if (hw) {
        return hw[1] === '0'
          ? 'Dừng kiểm thử phần cứng'
          : `Kiểm thử phần cứng (phát ${hw[1]} V)`;
      }
      return HYBRID_CMD_LABEL[e.after ?? ''] ?? `Lệnh ${e.after ?? ''}`;
    }
    return hybridSettingsSummary(e.before, e.after);
  }
  if (e.kind === 'charger') return chargerSummary(e.before, e.after);
  if (e.action === 'schedule') {
    // On / off switch (InverterScheduleService.setEnabledByUserIdAndDeviceId).
    if (e.after?.startsWith(SCHEDULE_ENABLED_PREFIX)) {
      return e.after === `${SCHEDULE_ENABLED_PREFIX}1`
        ? 'Bật lập lịch'
        : 'Tắt lập lịch (chạy theo cài đặt)';
    }
    return scheduleSummary(e.before, e.after);
  }
  return inverterSettingsSummary(e.before, e.after);
}

@Injectable()
export class AuditLogService {
  private readonly logger = new Logger(AuditLogService.name);

  constructor(
    @InjectModel(AuditLog.name) private auditModel: Model<AuditLogDocument>,
  ) {}

  /** Services emit AUDIT_EVENT after a successful write; never throws. */
  @OnEvent(AUDIT_EVENT, { async: true })
  async record(e: AuditEvent): Promise<void> {
    if (e.before === e.after) return; // re-save of the same value
    try {
      await this.auditModel.create({
        userId: e.userId,
        deviceId: e.deviceId,
        kind: e.kind,
        action: e.action,
        source: e.ctx.source,
        actor: e.ctx.actor ?? null,
        actorLabel: e.ctx.actorLabel ?? null,
        before: e.before,
        after: e.after,
        summary: buildAuditSummary(e),
        ip: e.ctx.ip ?? null,
        userAgent: e.ctx.userAgent ?? null,
      });
    } catch (err) {
      this.logger.warn(`audit write failed: ${(err as Error).message}`);
    }
  }

  /**
   * Newest first. `before` = ISO date cursor (createdAt of the last row of
   * the previous page). Owners don't get ip / user agent.
   */
  async list(opts: {
    userId?: string;
    deviceId?: string;
    kind?: 'inverter' | 'charger' | 'hybrid';
    before?: string;
    limit?: number;
    withNetwork?: boolean;
  }): Promise<{ data: AuditLogRow[]; nextBefore: string | null }> {
    const limit = Math.min(Math.max(Number(opts.limit) || 30, 1), 100);
    const filter: Record<string, unknown> = {};
    if (opts.userId) filter.userId = opts.userId;
    if (opts.deviceId) filter.deviceId = opts.deviceId;
    if (opts.kind) filter.kind = opts.kind;
    if (opts.before) {
      const d = new Date(opts.before);
      if (!Number.isNaN(d.getTime())) filter.createdAt = { $lt: d };
    }
    const projection: Record<string, 0> = opts.withNetwork
      ? { __v: 0 }
      : { __v: 0, ip: 0, userAgent: 0 };
    const rows = await this.auditModel
      .find(filter, projection)
      .sort({ createdAt: -1 })
      .limit(limit + 1)
      .lean()
      .maxTimeMS(5000)
      .exec();
    const more = rows.length > limit;
    const data = rows.slice(0, limit).map((r) => ({
      ...r,
      _id: String(r._id),
    })) as unknown as AuditLogRow[];
    return {
      data,
      nextBefore: more
        ? new Date(data[data.length - 1].createdAt).toISOString()
        : null,
    };
  }
}
