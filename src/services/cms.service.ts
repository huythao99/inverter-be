import {
  Injectable,
  Logger,
  UnauthorizedException,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Model } from 'mongoose';
import * as bcrypt from 'bcrypt';
import { Decimal } from 'decimal.js';
import { Admin, AdminDocument } from '../models/admin.schema';
import {
  InverterDevice,
  InverterDeviceDocument,
} from '../models/inverter-device.schema';
import {
  MqttCredential,
  MqttCredentialDocument,
} from '../models/mqtt-credential.schema';
import {
  DailyTotals,
  DailyTotalsDocument,
} from '../models/daily-totals.schema';
import {
  InverterData,
  InverterDataDocument,
} from '../models/inverter-data.schema';
import {
  InverterSetting,
  InverterSettingDocument,
} from '../models/inverter-setting.schema';
import {
  InverterSchedule,
  InverterScheduleDocument,
} from '../models/inverter-schedule.schema';
import { DailyTotalsService } from './daily-totals.service';
import { UserEmailService } from './user-email.service';
import {
  DeviceQueryDto,
  AnalyticsQueryDto,
  UpdateDeviceDto,
  UpdateSettingsDto,
} from '../dto/cms-query.dto';
import { AdminLoginDto } from '../dto/admin-login.dto';
import {
  ChargerDevice,
  ChargerDeviceDocument,
} from '../models/charger-device.schema';
import {
  HybridDevice,
  HybridDeviceDocument,
} from '../models/hybrid-device.schema';
import { MqttService } from './mqtt.service';

export interface DashboardStats {
  /** Inverters only (chargers / hybrids: their own dashboards). */
  totalDevices: number;
  /** Customers: distinct owners of an inverter, charger or hybrid. */
  totalUsers: number;
  /** Owners who added a device (any product) in the last 7 days. */
  newUsersThisWeek: number;
  todayTotalA: number;
  todayTotalA2: number;
  devicesAddedToday: number;
  devicesAddedThisWeek: number;
}

export interface AnalyticsData {
  dailyTotals: Array<{
    date: string;
    totalA: number;
    totalA2: number;
    deviceCount: number;
  }>;
  deviceStats: Array<{
    deviceId: string;
    deviceName: string;
    userId: string;
    totalA: number;
    totalA2: number;
    lastUpdated: Date;
  }>;
  summary: {
    totalA: number;
    totalA2: number;
    uniqueDevices: number;
    uniqueUsers: number;
    averageDailyA: number;
    averageDailyA2: number;
  };
}

export type NewDevicesPeriod = 'week' | 'month';
export type DeviceKind = 'inverter' | 'charger' | 'hybrid';

export interface NewDevicesBucket {
  /** First day of the bucket (GMT+7), "YYYY-MM-DD". */
  start: string;
  /** Week: "dd/mm" of its Monday; month: "mm/yyyy". */
  label: string;
  inverter: number;
  charger: number;
  hybrid: number;
  total: number;
}

const GMT7_MS = 7 * 3600_000;

/** Start (UTC instant) of the GMT+7 week (Monday) / month containing `at`. */
export function periodStart(at: Date, period: NewDevicesPeriod): Date {
  const local = new Date(at.getTime() + GMT7_MS); // fields read as UTC = GMT+7
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  if (period === 'month') return new Date(Date.UTC(y, m, 1) - GMT7_MS);
  const dow = (local.getUTCDay() + 6) % 7; // Monday = 0
  return new Date(Date.UTC(y, m, d - dow) - GMT7_MS);
}

/** The bucket after `start` (one week / one month later). */
export function nextPeriod(start: Date, period: NewDevicesPeriod): Date {
  const local = new Date(start.getTime() + GMT7_MS);
  const y = local.getUTCFullYear();
  const m = local.getUTCMonth();
  const d = local.getUTCDate();
  return period === 'month'
    ? new Date(Date.UTC(y, m + 1, 1) - GMT7_MS)
    : new Date(Date.UTC(y, m, d + 7) - GMT7_MS);
}

/**
 * Count devices per product into the last `count` weeks / months (oldest
 * first, the current one last, empty buckets included).
 */
export function bucketNewDevices(
  created: Record<DeviceKind, Date[]>,
  period: NewDevicesPeriod,
  count: number,
  now = new Date(),
): NewDevicesBucket[] {
  const starts: Date[] = [periodStart(now, period)];
  for (let i = 1; i < count; i++) {
    // Step back from the previous start: one ms before it is in the bucket before.
    starts.unshift(periodStart(new Date(starts[0].getTime() - 1), period));
  }
  const buckets: NewDevicesBucket[] = starts.map((s) => {
    const local = new Date(s.getTime() + GMT7_MS);
    const dd = String(local.getUTCDate()).padStart(2, '0');
    const mm = String(local.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = local.getUTCFullYear();
    return {
      start: `${yyyy}-${mm}-${dd}`,
      label: period === 'month' ? `${mm}/${yyyy}` : `${dd}/${mm}`,
      inverter: 0,
      charger: 0,
      hybrid: 0,
      total: 0,
    };
  });
  const edges = starts.map((s) => s.getTime());
  const end = nextPeriod(starts[starts.length - 1], period).getTime();
  for (const kind of ['inverter', 'charger', 'hybrid'] as const) {
    for (const at of created[kind]) {
      const t = new Date(at).getTime();
      if (!(t >= edges[0] && t < end)) continue;
      let i = edges.length - 1;
      while (i > 0 && t < edges[i]) i--;
      buckets[i][kind]++;
      buckets[i].total++;
    }
  }
  return buckets;
}

@Injectable()
export class CmsService implements OnModuleInit {
  private readonly logger = new Logger(CmsService.name);
  private readonly defaultAdminUsername: string;
  private readonly defaultAdminPassword: string;

  constructor(
    @InjectModel(Admin.name) private adminModel: Model<AdminDocument>,
    @InjectModel(InverterDevice.name)
    private inverterDeviceModel: Model<InverterDeviceDocument>,
    @InjectModel(ChargerDevice.name)
    private chargerDeviceModel: Model<ChargerDeviceDocument>,
    @InjectModel(HybridDevice.name)
    private hybridDeviceModel: Model<HybridDeviceDocument>,
    @InjectModel(MqttCredential.name)
    private mqttCredentialModel: Model<MqttCredentialDocument>,
    @InjectModel(DailyTotals.name)
    private dailyTotalsModel: Model<DailyTotalsDocument>,
    @InjectModel(InverterData.name)
    private inverterDataModel: Model<InverterDataDocument>,
    @InjectModel(InverterSetting.name)
    private inverterSettingModel: Model<InverterSettingDocument>,
    @InjectModel(InverterSchedule.name)
    private inverterScheduleModel: Model<InverterScheduleDocument>,
    private configService: ConfigService,
    private jwtService: JwtService,
    private mqttService: MqttService,
    private dailyTotalsService: DailyTotalsService,
    private userEmailService: UserEmailService,
  ) {
    this.defaultAdminUsername = this.configService.get<string>(
      'CMS_ADMIN_USERNAME',
      'admin',
    );
    this.defaultAdminPassword = this.configService.get<string>(
      'CMS_ADMIN_PASSWORD',
      'admin123',
    );
  }

  async onModuleInit() {
    await this.ensureDefaultAdminExists();
  }

  private async ensureDefaultAdminExists(): Promise<void> {
    const existingAdmin = await this.adminModel
      .findOne({ username: this.defaultAdminUsername })
      .exec();

    if (!existingAdmin) {
      const passwordHash = await bcrypt.hash(this.defaultAdminPassword, 10);
      await this.adminModel.create({
        username: this.defaultAdminUsername,
        passwordHash,
        role: 'super_admin',
        isActive: true,
      });
      this.logger.log(
        `Default admin user created: ${this.defaultAdminUsername}`,
      );
    }
  }

  // ==================== Authentication ====================

  async login(
    loginDto: AdminLoginDto,
  ): Promise<{ accessToken: string; admin: Partial<Admin> }> {
    const { username, password } = loginDto;

    const admin = await this.adminModel
      .findOne({ username, isActive: true })
      .exec();

    if (!admin) {
      throw new UnauthorizedException('Invalid credentials');
    }

    const isPasswordValid = await bcrypt.compare(password, admin.passwordHash);

    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid credentials');
    }

    // Update last login
    admin.lastLoginAt = new Date();
    admin.updatedAt = new Date();
    await admin.save();

    const payload = {
      sub: admin._id.toString(),
      username: admin.username,
      role: admin.role,
    };

    // expiresIn is already configured in module, use default sign
    const accessToken = this.jwtService.sign(payload);

    return {
      accessToken,
      admin: {
        username: admin.username,
        role: admin.role,
        lastLoginAt: admin.lastLoginAt,
      },
    };
  }

  async getProfile(admin: AdminDocument): Promise<Partial<Admin>> {
    return {
      username: admin.username,
      role: admin.role,
      isActive: admin.isActive,
      lastLoginAt: admin.lastLoginAt,
      createdAt: admin.createdAt,
    };
  }

  // ==================== Dashboard ====================

  async getDashboardStats(): Promise<DashboardStats> {
    const now = new Date();
    const todayStart = this.getGMT7DateStart(now);
    const weekStart = new Date(todayStart);
    weekStart.setDate(weekStart.getDate() - 7);

    const [
      totalDevices,
      owners,
      todayValues,
      devicesAddedToday,
      devicesAddedThisWeek,
    ] = await Promise.all([
      this.inverterDeviceModel.countDocuments().exec(),
      // (Was the number of MQTT accounts, which counts devices / HA / CMS
      // accounts, not customers.)
      this.owners(weekStart),
      // Convert to real daily values (autoCalculate deltas applied) before
      // summing — raw counters must never be summed.
      this.dailyTotalsService.getDailyValuesForRange({ start: todayStart }),
      this.inverterDeviceModel
        .countDocuments({
          createdAt: { $gte: todayStart },
        })
        .exec(),
      this.inverterDeviceModel
        .countDocuments({
          createdAt: { $gte: weekStart },
        })
        .exec(),
    ]);

    const todayTotalA = todayValues.reduce((sum, v) => sum + v.totalA, 0);
    const todayTotalA2 = todayValues.reduce((sum, v) => sum + v.totalA2, 0);

    return {
      totalDevices,
      totalUsers: owners.total,
      newUsersThisWeek: owners.newThisWeek,
      todayTotalA,
      todayTotalA2,
      devicesAddedToday,
      devicesAddedThisWeek,
    };
  }

  /** New devices per week / month (by createdAt, devices still registered). */
  async getNewDevices(
    period: NewDevicesPeriod,
    count: number,
  ): Promise<{ period: NewDevicesPeriod; buckets: NewDevicesBucket[] }> {
    const n = Math.max(1, Math.min(52, Math.round(count) || 12));
    // Start of the oldest bucket.
    let from = periodStart(new Date(), period);
    for (let i = 1; i < n; i++) {
      from = periodStart(new Date(from.getTime() - 1), period);
    }
    const dates = async (m: Model<{ createdAt?: Date }>) =>
      (
        await m
          .find({ createdAt: { $gte: from } })
          .select({ createdAt: 1, _id: 0 })
          .lean()
          .exec()
      )
        .map((d) => d.createdAt)
        .filter((d): d is Date => !!d);
    const [inverter, charger, hybrid] = await Promise.all([
      dates(this.inverterDeviceModel as unknown as Model<{ createdAt?: Date }>),
      dates(this.chargerDeviceModel as unknown as Model<{ createdAt?: Date }>),
      dates(this.hybridDeviceModel as unknown as Model<{ createdAt?: Date }>),
    ]);
    return {
      period,
      buckets: bucketNewDevices({ inverter, charger, hybrid }, period, n),
    };
  }

  /**
   * Distinct device owners over the three products; "new" = first device
   * added since `since` (no device before).
   */
  private async owners(
    since: Date,
  ): Promise<{ total: number; newThisWeek: number }> {
    const models = [
      this.inverterDeviceModel,
      this.chargerDeviceModel,
      this.hybridDeviceModel,
    ] as unknown as Model<{ userId: string; createdAt?: Date }>[];
    const firstSeen = new Map<string, number>();
    const lists = await Promise.all(
      models.map((m) =>
        m
          .aggregate<{
            _id: string;
            first: Date | null;
          }>([{ $group: { _id: '$userId', first: { $min: '$createdAt' } } }])
          .exec(),
      ),
    );
    for (const list of lists) {
      for (const r of list) {
        if (!r._id) continue;
        const t = r.first ? new Date(r.first).getTime() : 0;
        const prev = firstSeen.get(r._id);
        if (prev === undefined || t < prev) firstSeen.set(r._id, t);
      }
    }
    let newThisWeek = 0;
    for (const t of firstSeen.values()) if (t >= since.getTime()) newThisWeek++;
    return { total: firstSeen.size, newThisWeek };
  }

  async getAnalytics(query: AnalyticsQueryDto): Promise<AnalyticsData> {
    const { startDate, endDate, userId, deviceId } = query;

    let start: Date | undefined;
    let end: Date | undefined;

    if (startDate || endDate) {
      if (startDate) start = this.getGMT7DateStart(new Date(startDate));
      if (endDate) {
        end = new Date(
          this.getGMT7DateStart(new Date(endDate)).getTime() + 86400000 - 1,
        );
      }
    } else {
      // Default to last 30 days
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      start = this.getGMT7DateStart(thirtyDaysAgo);
    }

    // Real daily values with autoCalculate deltas applied (never raw counters).
    const values = await this.dailyTotalsService.getDailyValuesForRange({
      userId,
      deviceId,
      start,
      end,
    });

    // GMT+7 calendar-day label for a stored day-start instant.
    const dayLabel = (d: Date): string =>
      new Date(d.getTime() + 7 * 3600000).toISOString().slice(0, 10);

    // Group by day for the daily chart.
    const dailyMap = new Map<
      string,
      { totalA: Decimal; totalA2: Decimal; devices: Set<string> }
    >();
    // Group by device for the per-device leaderboard.
    const deviceMap = new Map<
      string,
      {
        deviceId: string;
        userId: string;
        totalA: Decimal;
        totalA2: Decimal;
        lastUpdated: Date;
      }
    >();

    for (const v of values) {
      const label = dayLabel(v.date);
      const deviceKey = `${v.userId}:${v.deviceId}`;

      const day = dailyMap.get(label);
      if (day) {
        day.totalA = day.totalA.plus(v.totalA);
        day.totalA2 = day.totalA2.plus(v.totalA2);
        day.devices.add(deviceKey);
      } else {
        dailyMap.set(label, {
          totalA: new Decimal(v.totalA),
          totalA2: new Decimal(v.totalA2),
          devices: new Set([deviceKey]),
        });
      }

      const dev = deviceMap.get(deviceKey);
      if (dev) {
        dev.totalA = dev.totalA.plus(v.totalA);
        dev.totalA2 = dev.totalA2.plus(v.totalA2);
        if (v.updatedAt > dev.lastUpdated) dev.lastUpdated = v.updatedAt;
      } else {
        deviceMap.set(deviceKey, {
          deviceId: v.deviceId,
          userId: v.userId,
          totalA: new Decimal(v.totalA),
          totalA2: new Decimal(v.totalA2),
          lastUpdated: v.updatedAt,
        });
      }
    }

    const dailyTotals = [...dailyMap.entries()]
      .map(([date, d]) => ({
        date,
        totalA: d.totalA.toNumber(),
        totalA2: d.totalA2.toNumber(),
        deviceCount: d.devices.size,
      }))
      .sort((a, b) => a.date.localeCompare(b.date));

    // Top 100 devices by totalA.
    const topDevices = [...deviceMap.values()]
      .sort((a, b) => b.totalA.comparedTo(a.totalA))
      .slice(0, 100);

    // Resolve device names in one query.
    const nameMap = new Map<string, string>();
    if (topDevices.length > 0) {
      const nameDocs = await this.inverterDeviceModel
        .find(
          { deviceId: { $in: topDevices.map((d) => d.deviceId) } },
          { userId: 1, deviceId: 1, deviceName: 1 },
        )
        .lean()
        .exec();
      for (const doc of nameDocs) {
        nameMap.set(`${doc.userId}:${doc.deviceId}`, doc.deviceName);
      }
    }

    const deviceStats = topDevices.map((d) => ({
      deviceId: d.deviceId,
      deviceName: nameMap.get(`${d.userId}:${d.deviceId}`) || d.deviceId,
      userId: d.userId,
      totalA: d.totalA.toNumber(),
      totalA2: d.totalA2.toNumber(),
      lastUpdated: d.lastUpdated,
    }));

    // Calculate summary
    const totalA = dailyTotals.reduce(
      (sum, d) => new Decimal(sum).plus(d.totalA).toNumber(),
      0,
    );
    const totalA2 = dailyTotals.reduce(
      (sum, d) => new Decimal(sum).plus(d.totalA2).toNumber(),
      0,
    );
    const uniqueDevices = new Set(deviceStats.map((d) => d.deviceId)).size;
    const uniqueUsers = new Set(deviceStats.map((d) => d.userId)).size;
    const daysCount = dailyTotals.length || 1;

    return {
      dailyTotals,
      deviceStats,
      summary: {
        totalA,
        totalA2,
        uniqueDevices,
        uniqueUsers,
        averageDailyA: totalA / daysCount,
        averageDailyA2: totalA2 / daysCount,
      },
    };
  }

  // ==================== Device Management ====================

  async getDevices(query: DeviceQueryDto): Promise<{
    data: Array<InverterDevice & { ownerEmail: string | null }>;
    total: number;
    page: number;
    totalPages: number;
  }> {
    const { page = 1, limit = 20, userId, deviceId, search } = query;
    const skip = (page - 1) * limit;

    const filter: any = {};
    if (userId) filter.userId = userId;
    if (deviceId) filter.deviceId = deviceId;
    if (search) {
      filter.$or = [
        { deviceId: { $regex: search, $options: 'i' } },
        { deviceName: { $regex: search, $options: 'i' } },
        { userId: { $regex: search, $options: 'i' } },
      ];
      // An email: also the devices of that Firebase account.
      const uid = await this.userEmailService.uidForSearch(search);
      if (uid) (filter.$or as any[]).push({ userId: uid });
    }

    const [rows, total] = await Promise.all([
      this.inverterDeviceModel
        .find(filter)
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
        .exec(),
      this.inverterDeviceModel.countDocuments(filter).exec(),
    ]);
    const data = await this.userEmailService.withOwners(rows);

    return {
      data,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getDeviceById(id: string): Promise<InverterDevice> {
    const device = await this.inverterDeviceModel.findById(id).exec();
    if (!device) {
      throw new NotFoundException(`Device with ID ${id} not found`);
    }
    return device;
  }

  async updateDevice(
    id: string,
    updateDto: UpdateDeviceDto,
  ): Promise<InverterDevice> {
    const device = await this.inverterDeviceModel
      .findByIdAndUpdate(
        id,
        { ...updateDto, updatedAt: new Date() },
        { new: true },
      )
      .exec();

    if (!device) {
      throw new NotFoundException(`Device with ID ${id} not found`);
    }

    return device;
  }

  async deleteDevice(id: string): Promise<{ message: string }> {
    const device = await this.inverterDeviceModel.findByIdAndDelete(id).exec();
    if (!device) {
      throw new NotFoundException(`Device with ID ${id} not found`);
    }
    return { message: `Device ${device.deviceId} deleted successfully` };
  }

  async getDeviceDetails(
    userId: string,
    deviceId: string,
  ): Promise<{
    device: InverterDevice | null;
    owner: {
      email: string | null;
      displayName: string | null;
      phoneNumber: string | null;
    };
    data: any;
    settings: any;
    schedule: any;
    dailyTotals: DailyTotals[];
  }> {
    const [device, data, settings, schedule, dailyTotals] = await Promise.all([
      this.inverterDeviceModel.findOne({ userId, deviceId }).lean().exec(),
      this.inverterDataModel.findOne({ userId, deviceId }).lean().exec(),
      this.inverterSettingModel.findOne({ userId, deviceId }).lean().exec(),
      this.inverterScheduleModel.findOne({ userId, deviceId }).lean().exec(),
      this.dailyTotalsModel
        .find({ userId, deviceId, deletedAt: null })
        .sort({ date: -1 })
        .limit(30)
        .lean()
        .exec(),
    ]);

    // Parse JSON values
    let parsedData: any = null;
    let parsedSettings: any = null;
    let parsedSchedule: any = null;

    if (data?.value) {
      try {
        parsedData = {
          ...data,
          parsedValue: JSON.parse(data.value),
        };
      } catch {
        parsedData = data;
      }
    }

    if (settings?.value) {
      try {
        parsedSettings = {
          ...settings,
          parsedValue: JSON.parse(settings.value),
        };
      } catch {
        parsedSettings = settings;
      }
    }

    if (schedule?.schedule) {
      try {
        parsedSchedule = {
          ...schedule,
          parsedSchedule: JSON.parse(schedule.schedule),
        };
      } catch {
        parsedSchedule = schedule;
      }
    }

    const owner = (await this.userEmailService.ownersOf([userId])).get(
      userId,
    ) ?? { email: null, displayName: null, phoneNumber: null };

    return {
      device,
      owner,
      data: parsedData,
      settings: parsedSettings,
      schedule: parsedSchedule,
      dailyTotals,
    };
  }

  // ==================== Firmware Update ====================

  /**
   * UART diagnostics: ask the ESP32 to stream every raw STM32 line on
   * inverter/{uid}/{id}/debug/uart for `minutes` (0 = stop). Needs ESP32
   * firmware with cmd/uart-debug; older firmware ignores the command. The
   * CMS reads the lines itself over MQTT (cms_viewer can read inverter/#).
   */
  /** ESP32 <-> STM32 link protocol setting of one device (by _id). */
  /**
   * Raw inputs of the "running on schedule or setting?" check (by device _id):
   * stored setting + schedule and the latest telemetry frame.
   */
  async getRunSourceData(id: string): Promise<{
    userId: string;
    deviceId: string;
    firmwareVersion: string | null;
    setting: { value: string; updatedAt: Date | null } | null;
    schedule: { schedule: string; updatedAt: Date | null } | null;
    data: { value: string; updatedAt: Date | null } | null;
  }> {
    const device = await this.inverterDeviceModel
      .findById(id, { userId: 1, deviceId: 1, firmwareVersion: 1 })
      .lean()
      .exec();
    if (!device) {
      throw new NotFoundException(`Device with ID ${id} not found`);
    }
    const { userId, deviceId } = device;
    const [setting, schedule, data] = await Promise.all([
      this.inverterSettingModel
        .findOne({ userId, deviceId }, { value: 1, updatedAt: 1 })
        .lean()
        .exec(),
      this.inverterScheduleModel
        .findOne({ userId, deviceId }, { schedule: 1, updatedAt: 1 })
        .lean()
        .exec(),
      this.inverterDataModel
        .findOne({ userId, deviceId }, { value: 1, updatedAt: 1 })
        .sort({ updatedAt: -1 })
        .lean()
        .exec(),
    ]);
    return {
      userId,
      deviceId,
      firmwareVersion: device.firmwareVersion ?? null,
      setting: setting
        ? { value: setting.value, updatedAt: setting.updatedAt ?? null }
        : null,
      schedule: schedule
        ? { schedule: schedule.schedule, updatedAt: schedule.updatedAt ?? null }
        : null,
      data: data
        ? { value: data.value, updatedAt: data.updatedAt ?? null }
        : null,
    };
  }

  async getStmProtocolSetting(id: string): Promise<{
    userId: string;
    deviceId: string;
    setting: 'auto' | 'new' | 'legacy';
  }> {
    const device = await this.inverterDeviceModel
      .findById(id, { userId: 1, deviceId: 1, stmProtocol: 1 })
      .lean()
      .exec();
    if (!device) {
      throw new NotFoundException(`Device with ID ${id} not found`);
    }
    return {
      userId: device.userId,
      deviceId: device.deviceId,
      setting: device.stmProtocol ?? 'auto',
    };
  }

  /**
   * Save the link protocol and push it (retained) to the device. Firmware
   * without the topic ignores it. `published` false = broker down: the value
   * is saved, re-save once MQTT is back.
   */
  async setStmProtocol(
    id: string,
    mode: 'auto' | 'new' | 'legacy',
  ): Promise<{
    userId: string;
    deviceId: string;
    setting: 'auto' | 'new' | 'legacy';
    published: boolean;
  }> {
    const device = await this.inverterDeviceModel
      .findByIdAndUpdate(
        id,
        { $set: { stmProtocol: mode } },
        { new: true, projection: { userId: 1, deviceId: 1 } },
      )
      .lean()
      .exec();
    if (!device) {
      throw new NotFoundException(`Device with ID ${id} not found`);
    }
    const published = await this.mqttService.emitStmProtocol(
      device.userId,
      device.deviceId,
      mode,
    );
    return {
      userId: device.userId,
      deviceId: device.deviceId,
      setting: mode,
      published,
    };
  }

  async setUartDebug(
    id: string,
    minutes: number,
  ): Promise<{ topic: string; debugTopic: string; minutes: number }> {
    const device = await this.inverterDeviceModel.findById(id).exec();
    if (!device) {
      throw new NotFoundException(`Device with ID ${id} not found`);
    }
    const base = `inverter/${device.userId}/${device.deviceId}`;
    const topic = `${base}/cmd/uart-debug`;
    // ts: the firmware ignores a command older than 2 min (redelivery).
    await this.mqttService.publish(topic, { minutes, ts: Date.now() });
    return { topic, debugTopic: `${base}/debug/uart`, minutes };
  }

  async triggerFirmwareUpdate(
    id: string,
    targetVersion: string,
  ): Promise<{
    message: string;
    topic: string;
    userId: string;
    deviceId: string;
    statusTopic: string;
    targetVersion: string;
  }> {
    const device = await this.inverterDeviceModel.findById(id).exec();
    if (!device) {
      throw new NotFoundException(`Device with ID ${id} not found`);
    }

    const topic = `inverter/${device.userId}/${device.deviceId}/firmware/update`;
    const statusTopic = `inverter/${device.userId}/${device.deviceId}/ota/status`;
    // Only { ts }: the ESP32 reacts to the topic and uses ts to ignore a stale
    // command. Keep it short - PubSubClient (256 B buffer on old firmware)
    // silently drops a longer packet. targetVersion is only returned to the CMS.
    const payload = { ts: Date.now() };

    await this.mqttService.publish(topic, payload);

    return {
      message: `Firmware update triggered for device ${device.deviceId}`,
      topic,
      userId: device.userId,
      deviceId: device.deviceId,
      statusTopic,
      targetVersion,
    };
  }

  // ==================== Settings ====================

  async getSettings(): Promise<any> {
    return {
      mqtt: {
        brokerHost: this.configService.get<string>(
          'MQTT_BROKER_HOST',
          'giabao-inverter.com',
        ),
        brokerPort: this.configService.get<number>('MQTT_BROKER_PORT', 1883),
        haStatePrefix: this.configService.get<string>(
          'HA_STATE_PREFIX',
          'inverter_ha',
        ),
      },
      cms: {
        jwtExpiresIn: this.configService.get<string>(
          'CMS_JWT_EXPIRES_IN',
          '24h',
        ),
      },
    };
  }

  async getMqttConfig(): Promise<any> {
    const superusers = this.configService
      .get<string>('MQTT_SUPERUSERS', 'giabao')
      .split(',')
      .map((u) => u.trim());

    return {
      broker: {
        host: this.configService.get<string>(
          'MQTT_BROKER_HOST',
          'giabao-inverter.com',
        ),
        port: this.configService.get<number>('MQTT_BROKER_PORT', 1883),
      },
      topics: {
        statePrefix: this.configService.get<string>(
          'HA_STATE_PREFIX',
          'inverter_ha',
        ),
        discoveryPrefix: 'homeassistant',
      },
      superusers,
      totalCredentials: await this.mqttCredentialModel
        .countDocuments({ isActive: true })
        .exec(),
    };
  }

  // ==================== Helpers ====================

  /** 00:00 Vietnam time of the day containing `date` (as a UTC instant). */
  private getGMT7DateStart(date: Date): Date {
    const offset = 7 * 3600000;
    const day = new Date(date.getTime() + offset).toISOString().slice(0, 10);
    return new Date(new Date(`${day}T00:00:00Z`).getTime() - offset);
  }
}
