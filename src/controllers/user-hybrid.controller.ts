import {
  BadRequestException,
  ConflictException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { FirebaseAuthGuard } from '../auth/guards/firebase-auth.guard';
import { CurrentFirebaseUser } from '../auth/decorators/firebase-user.decorator';
import { FirebaseUser } from '../auth/strategies/firebase.strategy';
import { auditCtx } from '../utils/audit-context';
import { HybridDeviceService } from '../services/hybrid-device.service';
import {
  HybridSettingService,
  hybridOpenRequest,
} from '../services/hybrid-setting.service';
import {
  HybridDataService,
  hybridHwTestActive,
} from '../services/hybrid-data.service';
import { HybridFirmwareService } from '../services/hybrid-firmware.service';
import { AuditLogService } from '../services/audit-log.service';
import { EspFirmwareService } from '../services/esp-firmware.service';
import { StmFirmwareService } from '../services/stm-firmware.service';
import { BetaFirmwareDeviceService } from '../services/beta-firmware-device.service';
import { MqttService } from '../services/mqtt.service';
import { compareFirmwareVersions } from '../services/firmware.service';

/** Between two user-triggered ESP32 updates of the same device. */
const ESP_UPDATE_COOLDOWN_MS = 3 * 60 * 1000;
import { HOURLY_MIN_ESP_FW, hourlySlotAt } from '../constants/hybrid-schedule';
import { hybridHwtestView } from '../constants/hybrid-hwtest';
import {
  HYBRID_CONFIG_KEYS,
  HYBRID_READONLY_KEYS,
  hybridPendingKeys,
  hybridEnergyBars,
  hybridPowerCap,
  vnDay,
} from '../constants/hybrid.constants';

/** Battery system (SYS, V) from $CFG, else $ADV; undefined = not read yet. */
function hybridSys(
  d?: {
    cfg?: Record<string, string> | null;
    adv?: Record<string, string> | null;
  } | null,
): number | undefined {
  const n = Number(d?.cfg?.SYS ?? d?.adv?.SYS);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

// End-user (app/web) hybrid API. Auth: Firebase JWT, like /api/user/chargers.
@Controller('api/user/hybrids')
@UseGuards(FirebaseAuthGuard)
export class UserHybridController {
  constructor(
    private readonly devices: HybridDeviceService,
    private readonly settings: HybridSettingService,
    private readonly data: HybridDataService,
    private readonly firmware: HybridFirmwareService,
    private readonly audit: AuditLogService,
    private readonly espFirmware: EspFirmwareService,
    private readonly stm: StmFirmwareService,
    private readonly beta: BetaFirmwareDeviceService,
    private readonly mqtt: MqttService,
  ) {}

  private readonly espUpdateAt = new Map<string, number>();
  private readonly listLogger = new Logger('UserHybrid');

  private async assertOwned(userId: string, deviceId: string) {
    const device = await this.devices.findByUserIdAndDeviceId(userId, deviceId);
    if (!device) throw new NotFoundException(`Hybrid ${deviceId} not found`);
    return device;
  }

  private ctx(req: Request, user: FirebaseUser) {
    return auditCtx(req, { actor: user.uid, actorLabel: user.email ?? null });
  }

  @Get()
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async list(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Headers('x-client') client?: string,
  ) {
    const hybrids = await this.devices.findByUserId(user.uid);
    // Support: "tab Hybrid trống trên app nhưng web có" -> grep uid / email
    // trong log (pm2 logs | grep HybridList) để biết app đăng nhập ai.
    this.listLogger.log(
      `HybridList uid=${user.uid} email=${user.email ?? '-'} client=${client ?? 'web'} n=${hybrids.length}`,
    );
    return { hybrids };
  }

  // One-time code passed to the device during setup (valid 30 min).
  @Post('claim')
  createClaim(@CurrentFirebaseUser() user: FirebaseUser) {
    return this.devices.createClaim(user.uid);
  }

  @Get('firmware/newest')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  newestFirmware(@Query('deviceId') deviceId?: string) {
    return this.firmware.getNewestFirmwareVersion(deviceId);
  }

  @Get(':deviceId')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  get(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    return this.assertOwned(user.uid, deviceId);
  }

  @Patch(':deviceId')
  async update(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Body() body: { deviceName?: string; description?: string },
  ) {
    await this.assertOwned(user.uid, deviceId);
    return this.devices.update(user.uid, deviceId, body ?? {});
  }

  // Same as PATCH /:deviceId { description } (route kept for the app, which
  // calls /description like for chargers).
  @Patch(':deviceId/description')
  async updateDescription(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Body('description') description: string,
  ) {
    await this.assertOwned(user.uid, deviceId);
    const device = await this.devices.update(user.uid, deviceId, {
      description: typeof description === 'string' ? description : '',
    });
    return { message: 'Description updated successfully', device };
  }

  @Delete(':deviceId')
  async remove(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    const removed = await this.devices.remove(user.uid, deviceId);
    if (!removed) throw new NotFoundException(`Hybrid ${deviceId} not found`);
    await Promise.all([
      this.data.removeDevice(user.uid, deviceId),
      this.settings.remove(user.uid, deviceId),
    ]).catch(() => {});
    return removed;
  }

  // Latest merged telemetry/config with online/offline status.
  @Get(':deviceId/data/latest')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async latest(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    await this.assertOwned(user.uid, deviceId);
    const [d, s] = await Promise.all([
      this.data.findLatest(user.uid, deviceId),
      this.settings.get(user.uid, deviceId),
    ]);
    // Hourly schedule (§14) for the overview: on/off, version and slot times;
    // `sched` (the ESP32's $SCHED) says which slot runs.
    const hourly = s.hourly
      ? {
          en: s.hourly.en,
          ver: s.hourly.ver,
          slots: s.hourly.slots.map((k) => ({ from: k.from, to: k.to })),
        }
      : null;
    return {
      ...(d ?? { userId: user.uid, deviceId, status: 'offline' }),
      hourly,
    };
  }

  /**
   * Config view for the settings screen:
   * - config: keys the user set (server-owned, the device enforces them)
   * - cfg: the machine's latest $CFG (applied values + read-only keys)
   * - pending: config keys the machine doesn't run yet
   * - src: LOCAL = the machine refuses remote changes ("Cai dat tu = APP")
   * - lastNak: last refused SET / CMD { of, err, key?, at }
   */
  @Get(':deviceId/settings')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async getSettings(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    await this.assertOwned(user.uid, deviceId);
    const [s, d] = await Promise.all([
      this.settings.get(user.uid, deviceId),
      this.data.findLatest(user.uid, deviceId),
    ]);
    return this.settingsView(s, d);
  }

  // Partial config: { MODE?, PCHG?, PEXP?, PIMP?, VEXP?, VCUT?, VRES?, PMAX?, PCMAX?, PMAXOG? }
  // (or the same under "config"). 400 { errors: [{ key, message }] } if invalid.
  @Patch(':deviceId/settings')
  async updateSettings(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
  ) {
    await this.assertOwned(user.uid, deviceId);
    const d = await this.data.findLatest(user.uid, deviceId);
    this.assertNotHwTest(d);
    const input =
      body && typeof body.config === 'object' && body.config !== null
        ? (body.config as Record<string, unknown>)
        : (body ?? {});
    const s = await this.settings.update(
      user.uid,
      deviceId,
      input,
      d?.cfg,
      this.ctx(req, user),
      d?.info?.FW ?? null,
      d?.cfgAt ?? null,
      hybridSys(d),
    );
    return this.settingsView(s, d);
  }

  private settingsView(
    s: Awaited<ReturnType<HybridSettingService['get']>>,
    d: Awaited<ReturnType<HybridDataService['findLatest']>>,
  ) {
    const cfg = d?.cfg ?? null;
    // Only a change not yet confirmed by the machine: the form shows the
    // machine's $CFG otherwise (it may have been changed on the machine).
    const open = hybridOpenRequest(s.request, d?.cfgAt);
    const shown = open?.config ?? {};
    return {
      ...s,
      config: shown,
      keys: HYBRID_CONFIG_KEYS,
      readonlyKeys: HYBRID_READONLY_KEYS,
      cfg,
      cfgAt: d?.cfgAt ?? null,
      src: cfg?.SRC ?? d?.tlm?.SRC ?? null,
      pending: hybridPendingKeys(shown, cfg),
      // When the open change was saved (app: "đã lưu lúc …, chờ máy").
      requestAt: open?.at ?? null,
      lastNak: d?.lastNak ?? null,
      status: d?.status ?? 'offline',
      // STM32 firmware ($INFO FW): app greys out modes it can't run.
      fw: d?.info?.FW ?? null,
      // §14: while on, PMAX / VEXP show "Theo lịch" and are locked.
      hourly: s.hourly ? { en: s.hourly.en, ver: s.hourly.ver } : null,
      // STM32 5.4.37: PMAX / PCMAX cap from $ADV SYS (null = SYS unknown).
      sys: hybridSys(d) ?? null,
      powerCap: hybridPowerCap(hybridSys(d)),
      // STM32 >= 5.4.30: "HWTEST" = hardware test on the machine (read-only).
      ist: hybridHwTestActive(d) ? 'HWTEST' : (d?.tlm?.IST ?? null),
      hwTest: hybridHwTestActive(d),
    };
  }

  /**
   * STM32 >= 5.4.30: while the machine runs its hardware test (IST=HWTEST,
   * started from its keys, ends by itself within ~150 s) nothing is sent to
   * it. Only a recent $TLM counts, so a device that went offline mid-test is
   * not locked.
   */
  private assertNotHwTest(
    d: Awaited<ReturnType<HybridDataService['findLatest']>>,
  ) {
    if (hybridHwTestActive(d)) {
      throw new ConflictException({
        statusCode: 409,
        code: 'HWTEST',
        message: 'Máy đang kiểm thử phần cứng, thử lại khi kiểm thử xong',
      });
    }
  }

  // { cmd: "FAULT_RST" | "STOP" | "RUN" | "SAVE" | "LFMEAS" } -> hybrid/{uid}/{dev}/cmd/action.
  @Post(':deviceId/command')
  @HttpCode(HttpStatus.OK)
  async command(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Body('cmd') cmd: string,
    @Req() req: Request,
  ) {
    await this.assertOwned(user.uid, deviceId);
    this.assertNotHwTest(await this.data.findLatest(user.uid, deviceId));
    return this.settings.command(user.uid, deviceId, cmd, this.ctx(req, user));
  }

  // ---- Hardware test (STM32 >= 5.4.41, ESP32 >= 1.3.14) --------------------

  /** Test state: running, live readings ($HWT), conclusion, last refusal. */
  @Get(':deviceId/hwtest')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async hwtest(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    const device = await this.assertOwned(user.uid, deviceId);
    const d = await this.data.findLatest(user.uid, deviceId);
    return hybridHwtestView(d, device.firmwareVersion);
  }

  /**
   * { v: 100 } start (10..180 Vrms; the ESP32 stops the machine first and
   * runs it again after), { v: 0 } stop. Poll GET hwtest for the outcome.
   */
  @Post(':deviceId/hwtest')
  @HttpCode(HttpStatus.OK)
  async hwtestSet(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Body('v') v: unknown,
    @Req() req: Request,
  ) {
    const device = await this.assertOwned(user.uid, deviceId);
    const d = await this.data.findLatest(user.uid, deviceId);
    const view = hybridHwtestView(d, device.firmwareVersion);
    const requestAt = new Date();
    const r = await this.settings.hwTest(
      user.uid,
      deviceId,
      v,
      view,
      this.ctx(req, user),
    );
    if (r.v !== 0) {
      await this.data.markHwtRequest(user.uid, deviceId, requestAt);
    }
    return { ...r, requestAt };
  }

  // ---- Hourly PMAX / VEXP schedule (§14, run by the ESP32) -----------------

  /**
   * The customer's schedule, what the device reports ($SCHED: VER ST SLOT
   * ...), the limits to validate against (PMAX cap from SYS, VEXP between
   * VCUT and VCV) and whether the ESP32 firmware runs schedules.
   */
  @Get(':deviceId/schedule')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async getSchedule(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    const device = await this.assertOwned(user.uid, deviceId);
    const [s, d] = await Promise.all([
      this.settings.get(user.uid, deviceId),
      this.data.findLatest(user.uid, deviceId),
    ]);
    return this.scheduleView(s, d, device.firmwareVersion ?? null);
  }

  /** { en, def: {PMAX, VEXP}, slots: [{from:"HH:MM", to, PMAX, VEXP}] }. */
  @Put(':deviceId/schedule')
  async saveSchedule(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
  ) {
    const device = await this.assertOwned(user.uid, deviceId);
    const esp = device.firmwareVersion ?? '';
    if (!esp || compareFirmwareVersions(esp, HOURLY_MIN_ESP_FW) < 0) {
      throw new ConflictException({
        code: 'ESP_FW',
        message: `Cần cập nhật bộ điều khiển (ESP32) lên ${HOURLY_MIN_ESP_FW} để dùng lịch theo giờ`,
      });
    }
    const d = await this.data.findLatest(user.uid, deviceId);
    await this.settings.saveHourly(
      user.uid,
      deviceId,
      body,
      this.scheduleLimits(d),
      this.ctx(req, user),
    );
    const s = await this.settings.get(user.uid, deviceId);
    return this.scheduleView(s, d, esp);
  }

  private scheduleLimits(
    d: Awaited<ReturnType<HybridDataService['findLatest']>>,
  ) {
    const cfg = d?.cfg;
    const n = (v?: string) => {
      const x = Number(v);
      return v !== undefined && Number.isFinite(x) ? x : undefined;
    };
    return {
      cap: hybridPowerCap(hybridSys(d)),
      vcut: n(cfg?.VCUT),
      vcv: n(cfg?.VCV),
    };
  }

  private scheduleView(
    s: Awaited<ReturnType<HybridSettingService['get']>>,
    d: Awaited<ReturnType<HybridDataService['findLatest']>>,
    espFw: string | null,
  ) {
    const hourly = s.hourly ?? null;
    const status = d?.sched ?? null;
    const now = new Date(Date.now() + 7 * 3600_000); // UTC+7 wall clock
    const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
    return {
      schedule: hourly,
      // ESP32 report: ST OFF NOTIME OFFLINE LOCAL WAIT OK BUSY ERR.
      status,
      statusAt: d?.schedAt ?? null,
      // The device runs exactly this version.
      synced: !!hourly && !!status && Number(status.VER) === hourly.ver,
      // Slot of the current time (server clock), -1 = defaults.
      slotNow: hourly ? hourlySlotAt(hourly, minute) : -1,
      limits: { ...this.scheduleLimits(d), sys: hybridSys(d) ?? null },
      cfg: d?.cfg
        ? {
            PMAX: d.cfg.PMAX,
            // STM32 5.4.43+: PMAX is the grid-tied limit only.
            PMAXOG: d.cfg.PMAXOG,
            VEXP: d.cfg.VEXP,
            PEXP: d.cfg.PEXP,
            // STM32 5.4.38+: below VEXP, LOAD rests instead of grid charging.
            MODE: d.cfg.MODE,
          }
        : null,
      src: d?.cfg?.SRC ?? d?.tlm?.SRC ?? null,
      online: d?.status === 'online',
      espFw,
      supported:
        !!espFw && compareFirmwareVersions(espFw, HOURLY_MIN_ESP_FW) >= 0,
      minEspFw: HOURLY_MIN_ESP_FW,
    };
  }

  // ---- Advanced settings menu (STM32 >= 5.4.12, protocol §13) -------------

  /** Last $ADV, whether this STM32 has the menu, outcome of the last change. */
  @Get(':deviceId/advanced')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async advanced(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    await this.assertOwned(user.uid, deviceId);
    return this.data.advanced(user.uid, deviceId);
  }

  /** Ask the device for $ADV ({ watch: s }: every 1 s, calibration page). */
  @Post(':deviceId/advanced/read')
  @HttpCode(HttpStatus.OK)
  async advancedRead(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Body('watch') watch?: number,
  ) {
    await this.assertOwned(user.uid, deviceId);
    await this.settings.advRead(user.uid, deviceId, watch);
    return this.data.advanced(user.uid, deviceId);
  }

  /**
   * { pw, set?: { VCV: 55, ... } }: $SETADV with the menu password (only pw =
   * check it / unlock the menu). Result: poll GET advanced until `result`.
   */
  @Post(':deviceId/advanced')
  @HttpCode(HttpStatus.OK)
  async advancedSet(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Body('pw') pw: unknown,
    @Body('set') set: unknown,
    @Req() req: Request,
  ) {
    await this.assertOwned(user.uid, deviceId);
    this.assertNotHwTest(await this.data.findLatest(user.uid, deviceId));
    // Taken before sending: a reply stored before markAdvRequest still counts.
    const requestAt = new Date();
    const r = await this.settings.advSet(
      user.uid,
      deviceId,
      pw,
      set,
      this.ctx(req, user),
    );
    await this.data.markAdvRequest(user.uid, deviceId, requestAt);
    return { ...r, requestAt };
  }

  /**
   * Daily energy (Wh, VN days): ?from=YYYY-MM-DD&to=YYYY-MM-DD (default:
   * last 30 days). edis/echg = battery discharge/charge, eimp/eexp = grid
   * import/export.
   */
  @Get(':deviceId/energy')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async energy(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    await this.assertOwned(user.uid, deviceId);
    const re = /^\d{4}-\d{2}-\d{2}$/;
    const today = vnDay();
    const end = to && re.test(to) ? to : today;
    const start =
      from && re.test(from)
        ? from
        : vnDay(new Date(Date.now() - 29 * 24 * 3600_000));
    if (start > end) throw new BadRequestException('from must be <= to');
    const monthStart = `${today.slice(0, 8)}01`;
    const [days, monthDays, latest] = await Promise.all([
      this.data.energy(user.uid, deviceId, start, end),
      this.data.energy(user.uid, deviceId, monthStart, today),
      this.data.findLatest(user.uid, deviceId),
    ]);
    const zero = { day: today, edis: 0, echg: 0, eimp: 0, eexp: 0 };
    const month = {
      month: today.slice(0, 7),
      edis: 0,
      echg: 0,
      eimp: 0,
      eexp: 0,
    };
    for (const d of monthDays) {
      month.edis += d.edis;
      month.echg += d.echg;
      month.eimp += d.eimp;
      month.eexp += d.eexp;
    }
    const e = latest?.etot;
    return {
      from: start,
      to: end,
      today: days.find((x) => x.day === today) ?? zero,
      month,
      // Lifetime totals from the STM32 flash ($ETOT, firmware 5.4.3+ with
      // protocol v1.1); null for older firmware.
      total: e
        ? { edis: e.EDIS, echg: e.ECHG, eimp: e.EIMP, eexp: e.EEXP }
        : null,
      totalAt: latest?.etotAt ?? null,
      days,
    };
  }

  /**
   * Energy chart (Wh): ?year=YYYY&month=M -> one bar per day of that month;
   * ?year=YYYY alone -> one bar per month of that year. Defaults: this
   * month (Vietnam time). { year, month, bars: [{key, edis, echg, eimp,
   * eexp}], total: {edis, echg, eimp, eexp} }.
   */
  @Get(':deviceId/energy/chart')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async energyChart(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Query('year') yearIn?: string,
    @Query('month') monthIn?: string,
  ) {
    await this.assertOwned(user.uid, deviceId);
    const today = vnDay();
    const year = yearIn ? Number(yearIn) : Number(today.slice(0, 4));
    const month =
      monthIn === undefined
        ? yearIn
          ? undefined
          : Number(today.slice(5, 7))
        : Number(monthIn);
    if (
      !Number.isInteger(year) ||
      year < 2020 ||
      year > 2100 ||
      (month !== undefined &&
        (!Number.isInteger(month) || month < 1 || month > 12))
    ) {
      throw new BadRequestException('year / month không hợp lệ');
    }
    const pad = (n: number) => String(n).padStart(2, '0');
    const from = month ? `${year}-${pad(month)}-01` : `${year}-01-01`;
    const to = month ? `${year}-${pad(month)}-31` : `${year}-12-31`;
    const days = await this.data.energy(user.uid, deviceId, from, to);
    const bars = hybridEnergyBars(days, year, month);
    const total = { edis: 0, echg: 0, eimp: 0, eexp: 0 };
    for (const b of bars) {
      total.edis += b.edis;
      total.echg += b.echg;
      total.eimp += b.eimp;
      total.eexp += b.eexp;
    }
    return { year, month: month ?? null, bars, total };
  }

  @Get(':deviceId/activity')
  async activity(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Query('before') before?: string,
    @Query('limit') limit?: number,
  ) {
    await this.assertOwned(user.uid, deviceId);
    return this.audit.list({
      userId: user.uid,
      deviceId,
      kind: 'hybrid',
      before,
      limit,
    });
  }

  @Get(':deviceId/firmware/version')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async firmwareVersion(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    const device = await this.assertOwned(user.uid, deviceId);
    return { firmwareVersion: device.firmwareVersion ?? null };
  }

  /**
   * "Cập nhật" tab: both chips with their version, the version offered
   * (stable, or beta for beta-list devices), whether an update is available
   * and the release notes up to the offered version, newest first.
   *   esp: ESP32 controller (OTA over WiFi, progress on .../ota/status)
   *   stm: STM32 power board (flashed by the ESP32, .../stm/ota/status)
   */
  @Get(':deviceId/firmware')
  @Header('Cache-Control', 'no-cache, no-store, must-revalidate')
  async firmwareOverview(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    const device = await this.assertOwned(user.uid, deviceId);
    const current = device.firmwareVersion ?? '';
    const target = this.firmware.getNewestFirmwareVersion(deviceId).version;
    const hasTarget = !!target && target !== '0.0.0';
    const espReleases = hasTarget
      ? await this.espFirmware.releaseNotes('hybrid', target).catch(() => [])
      : [];
    const stmInfo = await this.stm.describeByUserDevice(
      user.uid,
      deviceId,
      'hybrid',
    );
    const stmReleases = await this.stm
      .releases('hybrid', stmInfo, this.beta.isBeta(deviceId, user.uid))
      .catch(() => []);
    return {
      esp: {
        currentVersion: current || null,
        targetVersion: hasTarget ? target : null,
        updateAvailable:
          hasTarget &&
          !!current &&
          compareFirmwareVersions(current, target) < 0,
        releases: espReleases.map((r) => ({
          ...r,
          installed: r.version === current,
          isNew: !!current && compareFirmwareVersions(r.version, current) > 0,
        })),
      },
      stm: { ...stmInfo, releases: stmReleases },
    };
  }

  // Start an ESP32 OTA (progress on hybrid/{uid}/{dev}/ota/status). Only when
  // a newer build is offered; one request per device per 3 min.
  @Post(':deviceId/firmware/update')
  async updateFirmware(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
  ) {
    const device = await this.assertOwned(user.uid, deviceId);
    const current = device.firmwareVersion ?? '';
    const target = this.firmware.getNewestFirmwareVersion(deviceId).version;
    if (!target || target === '0.0.0') {
      throw new BadRequestException('Chưa có bản firmware cho thiết bị này');
    }
    if (current && compareFirmwareVersions(current, target) >= 0) {
      throw new BadRequestException(
        `Thiết bị đã ở phiên bản mới nhất (${current})`,
      );
    }
    if (!this.mqtt.isConnected()) {
      throw new HttpException(
        'Máy chủ MQTT đang mất kết nối, vui lòng thử lại sau',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const key = `${user.uid}/${deviceId}`;
    const now = Date.now();
    const last = this.espUpdateAt.get(key) ?? 0;
    if (now - last < ESP_UPDATE_COOLDOWN_MS) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Đã gửi lệnh cập nhật, vui lòng chờ thiết bị cập nhật xong',
          retryAfterSeconds: Math.ceil(
            (ESP_UPDATE_COOLDOWN_MS - (now - last)) / 1000,
          ),
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (this.espUpdateAt.size > 1000) this.espUpdateAt.clear();
    this.espUpdateAt.set(key, now);
    const r = await this.firmware.triggerFirmwareUpdate(user.uid, deviceId);
    return {
      success: true,
      currentVersion: current || null,
      targetVersion: target,
      ...r,
    };
  }

  // STM32 power-board update (the device stops producing power ~40 s).
  @Post(':deviceId/stm/update')
  @HttpCode(HttpStatus.OK)
  async updateStm(
    @CurrentFirebaseUser() user: FirebaseUser,
    @Param('deviceId') deviceId: string,
    @Headers('x-client') client?: string,
  ) {
    await this.assertOwned(user.uid, deviceId);
    return this.stm.trigger(user.uid, deviceId, {
      kind: 'hybrid',
      source: client === 'mobile' ? 'app' : 'web',
    });
  }
}
