import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import { Model } from 'mongoose';
import {
  HybridSetRequest,
  HybridSetting,
  HybridSettingDocument,
} from '../models/hybrid-setting.schema';
import { MqttService } from './mqtt.service';
import { AUDIT_EVENT, AuditContext, AuditEvent } from '../utils/audit-context';
import {
  HYBRID_ADV_PW,
  HYBRID_COMMANDS,
  HybridCommand,
  HybridConfig,
  hybridConfigFromCfg,
  hybridSetBody,
  hybridUnsupported,
  mergeHybridConfig,
  num,
  parseHybridAdvSet,
  parseHybridPatch,
} from '../constants/hybrid.constants';
import {
  HourlyLimits,
  HybridHourlySchedule,
  hourlyAuditText,
  hourlyCommand,
  parseHourlyInput,
} from '../constants/hybrid-schedule';
import { parseHinvlfFrame } from './hybrid-data.service';
import {
  HWTEST_MAX_V,
  HWTEST_MIN_ESP_FW,
  HWTEST_MIN_V,
  HWTEST_MIN_STM_FW,
  type hybridHwtestView,
} from '../constants/hybrid-hwtest';

export interface HybridSettingView {
  userId: string;
  deviceId: string;
  /** Keys the user set (server-owned). The firmware enforces these. */
  config: HybridConfig;
  /** Same as the SET item list the firmware receives. */
  set: string;
  /** Last saved change (sent once to the device). */
  request?: HybridSetRequest | null;
  updatedAt: Date | null;
  /** Hourly PMAX / VEXP schedule (§14), null = never set. */
  hourly?: HybridHourlySchedule | null;
}

/** Re-send a schedule to a device reporting another version at most this often. */
const HOURLY_RESEND_MS = 60_000;

/** A saved change counts as "on its way" this long without a newer $CFG. */
const REQUEST_PENDING_MS = 3 * 60_000;

/**
 * The change the device has not confirmed yet: saved after the last $CFG and
 * less than 3 min ago. Afterwards the machine's $CFG is what the app shows
 * (the device sends a SET once; a refusal shows as lastNak).
 */
export function hybridOpenRequest(
  request: HybridSetRequest | null | undefined,
  cfgAt?: Date | string | null,
  now = Date.now(),
): HybridSetRequest | null {
  if (!request?.at) return null;
  const at = new Date(request.at).getTime();
  if (!Number.isFinite(at) || now - at >= REQUEST_PENDING_MS) return null;
  if (cfgAt && new Date(cfgAt).getTime() > at) return null;
  return request;
}

/**
 * Desired config of a hybrid (HINVLF v1, 10 writable keys) + one-shot commands.
 *
 * Protocol v1.1 / firmware >= 1.2: a saved change goes out ONCE as
 * cmd/action {cmd:"SET", set} (the ESP32 $SETs it, then $CMD,SAVE). The
 * device never re-applies anything on boot: the machine's $CFG is the truth.
 *
 * Firmware < 1.2: the config reaches the device by the retained trigger
 * hybrid/{uid}/{dev}/cmd/settings ("go pull it") and
 * GET /api/hybrid-setting/data/{uid}/{dev}?source=hardware -> { set }, which
 * the firmware also calls on boot and every 60 s. The firmware $SETs the
 * keys that differ from the STM32's $CFG and re-applies them after an STM32
 * reboot. Commands go on hybrid/{uid}/{dev}/cmd/action (not retained).
 */
@Injectable()
export class HybridSettingService {
  private readonly logger = new Logger(HybridSettingService.name);
  /** uid|dev -> last re-send of the schedule. */
  private readonly hourlyResentAt = new Map<string, number>();

  constructor(
    @InjectModel(HybridSetting.name)
    private readonly model: Model<HybridSettingDocument>,
    private readonly mqtt: MqttService,
    private readonly events: EventEmitter2,
  ) {}

  async get(userId: string, deviceId: string): Promise<HybridSettingView> {
    const doc = (await this.model
      .findOne({ userId, deviceId })
      .lean()
      .maxTimeMS(2000)
      .exec()) as (HybridSetting & { updatedAt?: Date }) | null;
    const config = doc?.config ?? {};
    return {
      userId,
      deviceId,
      config,
      set: hybridSetBody(config),
      request: doc?.request ?? null,
      updatedAt: doc?.updatedAt ?? null,
      hourly: doc?.hourly ?? null,
    };
  }

  /**
   * Validate + store a partial config. `cfg` = the machine's latest $CFG
   * (baseline for keys never set, and the VCV / VBMAX limits).
   * Throws 400 { message, errors: [{ key, message }] }.
   */
  async update(
    userId: string,
    deviceId: string,
    input: Record<string, unknown>,
    cfg: Record<string, string> | null | undefined,
    ctx?: AuditContext,
    fw?: string | null,
    cfgAt?: Date | string | null,
    sys?: number,
  ): Promise<HybridSettingView> {
    const { patch, errors: parseErrors } = parseHybridPatch(input);
    if (parseErrors.length) {
      throw new BadRequestException({
        message: 'Cài đặt không hợp lệ',
        errors: parseErrors,
      });
    }
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('Không có tham số nào để lưu');
    }
    const unsupported = hybridUnsupported(patch, cfg, fw);
    if (unsupported.length) {
      throw new BadRequestException({
        message: 'Máy chưa hỗ trợ cài đặt này',
        errors: unsupported,
      });
    }
    const before = await this.get(userId, deviceId);
    // §14: while the hourly schedule runs, PMAX / VEXP belong to it (the ESP32
    // would put them back within a minute anyway).
    if (before.hourly?.en) {
      const keys = (['PMAX', 'VEXP'] as const).filter((k) => k in patch);
      if (keys.length) {
        throw new BadRequestException({
          message:
            'Đang chạy lịch theo giờ: sửa Công suất tối đa / Mức giữ áp pin trong trang Lịch',
          errors: keys.map((key) => ({
            key,
            message: 'Theo lịch — sửa trong trang Lịch theo giờ',
          })),
        });
      }
    }
    // The machine's $CFG is the truth (it can be changed on the machine);
    // the stored config only when no $CFG has been seen yet.
    // Per-parameter "Áp dụng" (STM32 5.4.30 UI): a change the machine has not
    // confirmed yet stays part of the request, so a second row applied right
    // after does not drop the first (the device replaces its pending $SET).
    const open = cfg ? hybridOpenRequest(before.request, cfgAt) : null;
    const base = cfg
      ? { ...hybridConfigFromCfg(cfg), ...(open?.config ?? {}) }
      : { ...before.config };
    const limits = { VCV: num(cfg?.VCV), VBMAX: num(cfg?.VBMAX), fw, sys };
    const { changes, errors } = mergeHybridConfig(base, patch, limits);
    if (errors.length) {
      throw new BadRequestException({
        message: 'Cài đặt không hợp lệ',
        errors,
      });
    }
    const config: HybridConfig = { ...before.config, ...changes };
    const now = new Date();
    const pendingAll: HybridConfig = { ...(open?.config ?? {}), ...changes };
    const request: HybridSetRequest = {
      config: pendingAll,
      set: hybridSetBody(pendingAll),
      at: now,
    };
    await this.model
      .updateOne(
        { userId, deviceId },
        { $set: { config, request, updatedAt: now } },
        { upsert: true },
      )
      .exec();
    // Firmware >= 1.2: one $SET of what changed, then $CMD,SAVE.
    if (request.set) {
      void this.mqtt
        .emitHybridSet(userId, deviceId, request.set)
        .catch(() => {});
    }
    // Firmware < 1.2 pulls the whole config (it ignores the one-shot SET).
    void this.mqtt.emitSyncHybridSettings(userId, deviceId).catch(() => {});
    const after = hybridSetBody(config);
    if (request.set) {
      this.audit(
        ctx,
        userId,
        deviceId,
        'settings',
        before.set || null,
        request.set,
      );
    }
    return { userId, deviceId, config, set: after, request, updatedAt: now };
  }

  /** FAULT_RST / STOP / RUN -> cmd/action (QoS1, not retained). */
  async command(
    userId: string,
    deviceId: string,
    cmd: string,
    ctx?: AuditContext,
  ): Promise<{ cmd: HybridCommand; sentAt: Date }> {
    const c = String(cmd ?? '').toUpperCase();
    if (!(HYBRID_COMMANDS as readonly string[]).includes(c)) {
      throw new BadRequestException(
        `cmd must be one of ${HYBRID_COMMANDS.join(', ')}`,
      );
    }
    await this.mqtt.emitHybridCommand(userId, deviceId, c);
    this.audit(ctx, userId, deviceId, 'command', null, c);
    return { cmd: c as HybridCommand, sentAt: new Date() };
  }

  /** Advanced settings: $GET,ADV now, and every 1 s for `watch` s (max 60). */
  async advRead(userId: string, deviceId: string, watch?: unknown) {
    const w = Math.max(0, Math.min(60, Math.round(Number(watch) || 0)));
    await this.mqtt.emitHybridAdv(userId, deviceId, {
      cmd: 'ADV',
      ...(w ? { watch: w } : {}),
    });
  }

  /**
   * Advanced change ($SETADV, §13): only the password (= unlock the menu) or
   * password + items. The password goes to the device in this one message and
   * is never stored or logged; the audit log gets the items only.
   */
  async advSet(
    userId: string,
    deviceId: string,
    pw: unknown,
    items: unknown,
    ctx?: AuditContext,
  ): Promise<{ set: string }> {
    if (typeof pw !== 'string' || !HYBRID_ADV_PW.test(pw)) {
      throw new BadRequestException({
        message: 'Mật khẩu chỉ gồm chữ và số (tối đa 16 ký tự)',
        errors: [{ key: 'PW', message: 'Mật khẩu không hợp lệ' }],
      });
    }
    const input =
      items && typeof items === 'object' && !Array.isArray(items)
        ? (items as Record<string, unknown>)
        : {};
    const { set, errors } = parseHybridAdvSet(input);
    if (errors.length) {
      throw new BadRequestException({
        message: 'Cài đặt không hợp lệ',
        errors,
      });
    }
    await this.mqtt.emitHybridAdv(userId, deviceId, { cmd: 'SETADV', pw, set });
    if (set) {
      this.events.emit(AUDIT_EVENT, {
        ctx: ctx ?? { source: 'system' },
        userId,
        deviceId,
        kind: 'hybrid',
        action: 'advanced',
        before: null,
        after: set,
      } satisfies AuditEvent);
    }
    return { set };
  }

  /**
   * Hardware test (STM32 >= 5.4.41): v = 10..180 Vrms starts it, 0 stops it.
   * `view` = hybridHwtestView() of the device now: starting needs both
   * firmwares, the device online, SRC=ESP and no test running. Stopping is
   * always sent.
   */
  async hwTest(
    userId: string,
    deviceId: string,
    v: unknown,
    view: ReturnType<typeof hybridHwtestView>,
    ctx?: AuditContext,
  ): Promise<{ v: number }> {
    const n = Number(v);
    if (
      !Number.isInteger(n) ||
      (n !== 0 && (n < HWTEST_MIN_V || n > HWTEST_MAX_V))
    ) {
      throw new BadRequestException(
        `v: 0 (dừng) hoặc ${HWTEST_MIN_V} – ${HWTEST_MAX_V} V`,
      );
    }
    if (n !== 0) {
      const refuse = (code: string, message: string) => {
        throw new ConflictException({ statusCode: 409, code, message });
      };
      if (!view.espSupported) {
        refuse(
          'ESP_FW',
          `Cần cập nhật firmware ESP32 lên ${HWTEST_MIN_ESP_FW} trở lên`,
        );
      }
      if (view.stmSupported === false) {
        refuse(
          'STM_FW',
          `Cần cập nhật firmware máy (STM32) lên ${HWTEST_MIN_STM_FW} trở lên`,
        );
      }
      if (!view.online) refuse('OFFLINE', 'Thiết bị đang offline');
      if (view.src === 'LOCAL') {
        refuse(
          'LOCAL',
          'Máy đang đặt "Cài đặt từ = MÁY": chọn APP trên máy rồi thử lại',
        );
      }
      if (view.running) refuse('HWTEST', 'Máy đang kiểm thử phần cứng');
    }
    await this.mqtt.emitHybridHwTest(userId, deviceId, {
      cmd: 'HWTEST',
      v: n,
    });
    this.audit(ctx, userId, deviceId, 'command', null, `HWTEST ${n}`);
    return { v: n };
  }

  /** UART debug log on for `minutes` (0 = off, max 30). CMS only. */
  async rawLog(
    userId: string,
    deviceId: string,
    minutes: number,
    ctx?: AuditContext,
  ): Promise<{ minutes: number; until: Date | null }> {
    const m = Math.max(0, Math.min(30, Math.round(Number(minutes) || 0)));
    await this.mqtt.emitHybridRawLog(userId, deviceId, m);
    this.audit(ctx, userId, deviceId, 'command', null, `RAWLOG ${m}`);
    return { minutes: m, until: m ? new Date(Date.now() + m * 60_000) : null };
  }

  /** JK BMS over Bluetooth: pair / forget (mac) or pause (minutes, 0 = resume). */
  async bmsBle(
    userId: string,
    deviceId: string,
    input: { mac?: unknown; pause?: unknown },
    ctx?: AuditContext,
  ): Promise<{ mac?: string; pause?: number }> {
    const body: { mac?: string; pause?: number } = {};
    if (input.mac !== undefined) {
      if (typeof input.mac !== 'string') {
        throw new BadRequestException('MAC phải dạng AA:BB:CC:DD:EE:FF');
      }
      const mac = input.mac.trim().toUpperCase();
      if (mac && !/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) {
        throw new BadRequestException('MAC phải dạng AA:BB:CC:DD:EE:FF');
      }
      body.mac = mac;
    }
    if (input.pause !== undefined) {
      const p = Math.round(Number(input.pause));
      if (!Number.isFinite(p) || p < 0 || p > 60) {
        throw new BadRequestException('pause: 0 – 60 phút');
      }
      body.pause = p;
    }
    if (body.mac === undefined && body.pause === undefined) {
      throw new BadRequestException('mac hoặc pause');
    }
    await this.mqtt.emitHybridBmsBle(userId, deviceId, body);
    this.audit(
      ctx,
      userId,
      deviceId,
      'command',
      null,
      body.mac !== undefined
        ? `BMSBLE ${body.mac || 'quên'}`
        : `BMSBLE tạm dừng ${body.pause} phút`,
    );
    return body;
  }

  /**
   * Save the hourly schedule (§14) and send it to the device. Turning it off
   * makes the ESP32 put the defaults back and $CMD,SAVE them once.
   */
  async saveHourly(
    userId: string,
    deviceId: string,
    input: unknown,
    limits: HourlyLimits,
    ctx?: AuditContext,
  ): Promise<HybridHourlySchedule> {
    const { value, errors } = parseHourlyInput(input, limits);
    if (!value) {
      throw new BadRequestException({
        message: 'Lịch không hợp lệ',
        errors,
      });
    }
    const before = await this.get(userId, deviceId);
    const hourly: HybridHourlySchedule = {
      ...value,
      ver: (before.hourly?.ver ?? 0) + 1,
      updatedAt: new Date(),
    };
    await this.model
      .updateOne(
        { userId, deviceId },
        { $set: { hourly }, $setOnInsert: { config: {} } },
        { upsert: true },
      )
      .exec();
    await this.mqtt
      .emitHybridSchedule(userId, deviceId, hourlyCommand(hourly))
      .catch(() => {});
    this.hourlyResentAt.set(`${userId}|${deviceId}`, Date.now());
    this.events.emit(AUDIT_EVENT, {
      ctx: ctx ?? { source: 'system' },
      userId,
      deviceId,
      kind: 'hybrid',
      action: 'schedule',
      before: before.hourly ? hourlyAuditText(before.hourly) : null,
      after: hourlyAuditText(hourly),
    } satisfies AuditEvent);
    return hourly;
  }

  /**
   * The ESP32 reports the schedule version it runs ($SCHED, on change and
   * every 10 min). Another version than ours (it was offline when the
   * customer saved, or was reset): send ours again. A device still running
   * a schedule nobody here owns (removed and added again): turn it off.
   */
  @OnEvent('hybrid.data.received')
  async onDeviceSchedule(payload: {
    userId: string;
    deviceId: string;
    data?: Record<string, unknown>;
  }): Promise<void> {
    const raw = typeof payload.data?.raw === 'string' ? payload.data.raw : '';
    const frame = parseHinvlfFrame(raw);
    if (frame?.type !== 'SCHED') return;
    const { userId, deviceId } = payload;
    try {
      const key = `${userId}|${deviceId}`;
      const at = this.hourlyResentAt.get(key) ?? 0;
      if (Date.now() - at < HOURLY_RESEND_MS) return;
      const devVer = Number(frame.items.VER);
      const doc = (await this.model
        .findOne({ userId, deviceId })
        .select('hourly')
        .lean()
        .exec()) as { hourly?: HybridHourlySchedule } | null;
      const ours = doc?.hourly;
      let payloadOut: Record<string, unknown> | null = null;
      if (ours && ours.ver !== devVer) payloadOut = hourlyCommand(ours);
      else if (!ours && frame.items.EN === '1') {
        // No defaults known here: the device keeps its own (net_mqtt.cpp).
        payloadOut = { cmd: 'SCHED', v: (devVer || 0) + 1, en: 0 };
      }
      if (!payloadOut) return;
      this.hourlyResentAt.set(key, Date.now());
      await this.mqtt.emitHybridSchedule(userId, deviceId, payloadOut);
    } catch (e) {
      this.logger.warn(`hourly resend ${deviceId}: ${String(e)}`);
    }
  }

  async remove(userId: string, deviceId: string): Promise<void> {
    await this.model.deleteOne({ userId, deviceId }).exec();
  }

  private audit(
    ctx: AuditContext | undefined,
    userId: string,
    deviceId: string,
    action: 'settings' | 'command',
    before: string | null,
    after: string | null,
  ) {
    this.events.emit(AUDIT_EVENT, {
      ctx: ctx ?? { source: 'system' },
      userId,
      deviceId,
      kind: 'hybrid',
      action,
      before,
      after,
    } satisfies AuditEvent);
  }
}
