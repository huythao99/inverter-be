import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Device, DeviceDocument, DeviceKind } from '../models/device.schema';
import {
  TECHNICIAN_LEVELS,
  Technician,
  TechnicianDevice,
  TechnicianDeviceDocument,
  TechnicianDocument,
  TechnicianLevel,
} from '../models/technician.schema';
import { UserEmailService } from './user-email.service';
import {
  InverterData,
  InverterDataDocument,
} from '../models/inverter-data.schema';
import {
  ChargerData,
  ChargerDataDocument,
} from '../models/charger-data.schema';
import { HybridData, HybridDataDocument } from '../models/hybrid-data.schema';

// ---------------------------------------------------------------------------
// Which requests a technician may make on a customer's device
// ---------------------------------------------------------------------------

const DEVICE_PATH = /^\/api\/user\/(devices|chargers|hybrids)\/([^/]+)(\/.*)?$/;
const PATH_KIND: Record<string, DeviceKind> = {
  devices: 'inverter',
  chargers: 'charger',
  hybrids: 'hybrid',
};
// Static routes that share the prefix but are not a device.
const NOT_A_DEVICE = ['firmware', 'claim'];
/**
 * Changes a technician with "control" may make: settings, schedule,
 * grid-tie, commands, the hybrid advanced menu (still needs the machine
 * password), the hybrid hardware test, firmware updates, restart. Never: delete / rename / move the
 * device, its description, its sharing, its stored energy history.
 */
const CONTROL_WRITES = [
  'settings',
  'schedule',
  'grid-tie',
  'command',
  'advanced',
  // Hybrid hardware test (STM32 5.4.41): start / stop.
  'hwtest',
  'firmware',
  'stm',
  'restart',
];

export interface TechnicianTarget {
  kind: DeviceKind;
  deviceId: string;
  /** Anything but GET / HEAD: needs the "control" level. */
  write: boolean;
}

/**
 * Device a technician request targets, or null when a technician may never
 * make it (not a device route, or an owner-only change).
 */
export function parseTechnicianPath(
  method: string,
  path: string,
): TechnicianTarget | null {
  const m = DEVICE_PATH.exec(path || '');
  if (!m) return null;
  let deviceId: string;
  try {
    deviceId = decodeURIComponent(m[2]);
  } catch {
    return null;
  }
  if (!deviceId || NOT_A_DEVICE.includes(deviceId)) return null;
  const kind = PATH_KIND[m[1]];
  const verb = (method || '').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') {
    return { kind, deviceId, write: false };
  }
  const seg = (m[3] || '').split('/')[1] || '';
  if (!CONTROL_WRITES.includes(seg)) return null;
  return { kind, deviceId, write: true };
}

export function isTechnicianLevel(v: unknown): v is TechnicianLevel {
  return (TECHNICIAN_LEVELS as readonly unknown[]).includes(v);
}

/** An assignment with an owner covers only that account's unit. */
export function ownerMatches(
  a: { ownerUid?: string | null },
  ownerUid: string,
): boolean {
  return !a.ownerUid || a.ownerUid === ownerUid;
}

export const MAX_IDS_PER_ADD = 1000;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// "GTIControl1380-1396" or "GTIControl1380-GTIControl1396"; the number keeps
// the width of the first one ("HybridControl0016-0020").
const RANGE_RE = /^([A-Za-z_]+)(\d+)-(?:([A-Za-z_]+))?(\d+)$/;

/**
 * Device ids from what the admin typed: separated by spaces, commas, new
 * lines; "Prefix1380-1396" = a range. Duplicates removed.
 */
export function parseDeviceIds(input: unknown): {
  ids: string[];
  invalid: string[];
} {
  const tokens = (typeof input === 'string' ? input : '')
    .split(/[\s,;]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const ids = new Set<string>();
  const invalid: string[] = [];
  for (const t of tokens) {
    const r = RANGE_RE.exec(t);
    if (r && (!r[3] || r[3] === r[1])) {
      const [, prefix, a, , b] = r;
      const from = Number(a);
      const to = Number(b);
      if (to < from || to - from >= MAX_IDS_PER_ADD) {
        invalid.push(t);
        continue;
      }
      for (let n = from; n <= to; n++) {
        ids.add(prefix + String(n).padStart(a.length, '0'));
        if (ids.size > MAX_IDS_PER_ADD) break;
      }
    } else if (ID_RE.test(t) && !t.includes('-')) {
      ids.add(t);
    } else {
      invalid.push(t);
    }
    if (ids.size > MAX_IDS_PER_ADD) {
      throw new BadRequestException(
        `Tối đa ${MAX_IDS_PER_ADD} thiết bị mỗi lần`,
      );
    }
  }
  return { ids: [...ids], invalid };
}

const SEEN_EVERY_MS = 10 * 60_000;
/** Online in the list: data within this window (inverters report slower). */
const LIST_ONLINE_MS: Record<DeviceKind, number> = {
  inverter: 3 * 60_000,
  charger: 60_000,
  hybrid: 60_000,
};
/** Self-add attempts per technician (guessing emails / ids is slow). */
const SELF_ADD_MAX = 20;
const SELF_ADD_WINDOW_MS = 10 * 60_000;
const KINDS: readonly DeviceKind[] = ['inverter', 'charger', 'hybrid'];
const KIND_LABEL: Record<DeviceKind, string> = {
  inverter: 'hòa lưới',
  charger: 'bộ sạc',
  hybrid: 'hybrid',
};
const MQTT_CACHE_MS = 60_000;

/** One row of a technician's list; owner fields null = not installed yet. */
export interface TechnicianDeviceRow {
  assignmentId: string;
  deviceId: string;
  note: string | null;
  /** Owner set on the assignment (null = any account with this id). */
  assignedOwnerUid: string | null;
  ownerUid: string | null;
  ownerEmail: string | null;
  ownerName: string | null;
  kind: DeviceKind | null;
  deviceName: string | null;
  description: string | null;
  firmwareVersion: string | null;
  /** Last data from the device (null = never). */
  lastSeenAt: Date | null;
  /** null = not installed. */
  online: boolean | null;
  /** Fault code the device reports now (hybrid / charger), null = none. */
  fault: string | null;
  /** Hybrid: locked after repeated faults. */
  locked: boolean;
}

type DeviceRow = Pick<
  Device,
  | 'userId'
  | 'kind'
  | 'deviceId'
  | 'deviceName'
  | 'description'
  | 'firmwareVersion'
>;

@Injectable()
export class TechnicianService {
  private readonly mqttCache = new Map<string, { at: number; v: string[] }>();
  private readonly selfAddTries = new Map<string, number[]>();

  constructor(
    @InjectModel(Technician.name)
    private readonly techModel: Model<TechnicianDocument>,
    @InjectModel(TechnicianDevice.name)
    private readonly assignModel: Model<TechnicianDeviceDocument>,
    @InjectModel(Device.name)
    private readonly deviceModel: Model<DeviceDocument>,
    private readonly emails: UserEmailService,
    @InjectModel(InverterData.name)
    private readonly inverterData: Model<InverterDataDocument>,
    @InjectModel(ChargerData.name)
    private readonly chargerData: Model<ChargerDataDocument>,
    @InjectModel(HybridData.name)
    private readonly hybridData: Model<HybridDataDocument>,
  ) {}

  /**
   * Live state of the listed devices, key "kind|userId|deviceId": last data,
   * and the fault the device reports (hybrid $TLM FLT / LOCK, charger flt).
   */
  private async liveState(rows: DeviceRow[]) {
    const out = new Map<
      string,
      { at: Date | null; fault: string | null; locked: boolean }
    >();
    const ids = (k: DeviceKind) => [
      ...new Set(rows.filter((r) => r.kind === k).map((r) => r.deviceId)),
    ];
    const key = (k: DeviceKind, u: string, d: string) => `${k}|${u}|${d}`;
    const [inv, chg, hyb] = await Promise.all([
      ids('inverter').length
        ? this.inverterData
            .find(
              { deviceId: { $in: ids('inverter') } },
              { userId: 1, deviceId: 1, updatedAt: 1 },
            )
            .lean<{ userId: string; deviceId: string; updatedAt?: Date }[]>()
            .exec()
        : [],
      ids('charger').length
        ? this.chargerData
            .find(
              { deviceId: { $in: ids('charger') } },
              { userId: 1, deviceId: 1, lastSeenAt: 1, flt: 1, st: 1 },
            )
            .lean<
              {
                userId: string;
                deviceId: string;
                lastSeenAt?: Date;
                flt?: string;
              }[]
            >()
            .exec()
        : [],
      ids('hybrid').length
        ? this.hybridData
            .find(
              { deviceId: { $in: ids('hybrid') } },
              { userId: 1, deviceId: 1, lastSeenAt: 1, tlm: 1 },
            )
            .lean<
              {
                userId: string;
                deviceId: string;
                lastSeenAt?: Date;
                tlm?: Record<string, string>;
              }[]
            >()
            .exec()
        : [],
    ]);
    for (const d of inv)
      out.set(key('inverter', d.userId, d.deviceId), {
        at: d.updatedAt ?? null,
        fault: null,
        locked: false,
      });
    for (const d of chg) {
      const f = (d.flt ?? '0').trim();
      out.set(key('charger', d.userId, d.deviceId), {
        at: d.lastSeenAt ?? null,
        fault: f && f !== '0' ? f : null,
        locked: false,
      });
    }
    for (const d of hyb) {
      const f = (d.tlm?.FLT ?? '0').trim();
      // F1 + RFAST: retrying in 0.3 s, not a fault to show.
      const retrying = f === '1' && Number(d.tlm?.RFAST ?? 0) > 0;
      out.set(key('hybrid', d.userId, d.deviceId), {
        at: d.lastSeenAt ?? null,
        fault: f && f !== '0' && !retrying ? f : null,
        locked: d.tlm?.LOCK === '1',
      });
    }
    return {
      get: (r: DeviceRow) => out.get(key(r.kind, r.userId, r.deviceId)),
    };
  }

  // ======================= Request check (FirebaseAuthGuard) ================

  /**
   * Level this technician has on the owner's device right now, or null (not
   * assigned, role suspended / removed, no such device for that owner).
   * Never cached: a removal works on the next request.
   */
  async access(
    technicianUid: string,
    ownerUid: string,
    kind: DeviceKind,
    deviceId: string,
  ): Promise<TechnicianLevel | null> {
    const t = await this.techModel
      .findOne({ uid: technicianUid, active: true }, { level: 1 })
      .lean()
      .exec();
    if (!t) return null;
    const a = await this.assignModel
      .findOne({ technicianUid, deviceId })
      .lean()
      .exec();
    if (!a || !ownerMatches(a, ownerUid)) return null;
    const owned = await this.deviceModel.exists({
      userId: ownerUid,
      kind,
      deviceId,
    });
    if (!owned) return null;
    const seen = a.lastSeenAt ? new Date(a.lastSeenAt).getTime() : 0;
    if (Date.now() - seen > SEEN_EVERY_MS) {
      void this.assignModel
        .updateOne({ _id: a._id }, { $set: { lastSeenAt: new Date() } })
        .exec()
        .catch(() => {});
    }
    return t.level;
  }

  // ======================= The technician's side ===========================

  /** Role of this account: { technician: false } for everyone else. */
  async me(uid: string) {
    const t = await this.techModel.findOne({ uid }).lean().exec();
    if (!t) return { technician: false as const };
    const used = await this.assignModel.countDocuments({ technicianUid: uid });
    return {
      technician: true as const,
      active: t.active,
      name: t.name,
      level: t.level,
      maxDevices: t.maxDevices,
      used,
    };
  }

  /**
   * The technician's devices, one row per (device, owner); a device nobody
   * has added to an account yet is one row with ownerUid null.
   */
  async devices(technicianUid: string) {
    const t = await this.techModel
      .findOne({ uid: technicianUid })
      .lean()
      .exec();
    if (!t)
      return { active: false, level: 'view' as TechnicianLevel, items: [] };
    const assigns = await this.assignModel
      .find({ technicianUid })
      .sort({ deviceId: 1 })
      .lean()
      .exec();
    const rows = assigns.length
      ? await this.deviceModel
          .find(
            { deviceId: { $in: assigns.map((a) => a.deviceId) } },
            {
              userId: 1,
              kind: 1,
              deviceId: 1,
              deviceName: 1,
              description: 1,
              firmwareVersion: 1,
            },
          )
          .lean<DeviceRow[]>()
          .exec()
      : [];
    const byId = new Map<string, DeviceRow[]>();
    for (const r of rows)
      byId.set(r.deviceId, [...(byId.get(r.deviceId) ?? []), r]);
    const live = await this.liveState(rows);
    const now = Date.now();
    const owners = await this.emails.ownersOf([
      ...new Set([
        ...rows.map((r) => r.userId),
        ...assigns.flatMap((a) => (a.ownerUid ? [a.ownerUid] : [])),
      ]),
    ]);
    const items = assigns.flatMap((a): TechnicianDeviceRow[] => {
      const docs = (byId.get(a.deviceId) ?? []).filter((d) =>
        ownerMatches(a, d.userId),
      );
      const base = {
        assignmentId: (a._id as Types.ObjectId).toString(),
        deviceId: a.deviceId,
        note: a.note,
        assignedOwnerUid: a.ownerUid ?? null,
      };
      if (!docs.length) {
        return [
          {
            ...base,
            ownerUid: null,
            ownerEmail: a.ownerUid
              ? (owners.get(a.ownerUid)?.email ?? null)
              : null,
            ownerName: null,
            kind: null,
            deviceName: null,
            description: null,
            firmwareVersion: null,
            lastSeenAt: null,
            online: null,
            fault: null,
            locked: false,
          },
        ];
      }
      return docs.map((d) => {
        const o = owners.get(d.userId);
        const st = live.get(d);
        const at = st?.at ? new Date(st.at) : null;
        const online = !!at && now - at.getTime() < LIST_ONLINE_MS[d.kind];
        return {
          ...base,
          ownerUid: d.userId,
          ownerEmail: o?.email ?? null,
          ownerName: o?.displayName ?? null,
          kind: d.kind,
          deviceName: d.deviceName ?? null,
          description: d.description ?? null,
          firmwareVersion: d.firmwareVersion ?? null,
          lastSeenAt: at,
          online,
          // A fault seen while offline is old news: not shown.
          fault: online ? (st?.fault ?? null) : null,
          locked: online && !!st?.locked,
        };
      });
    });
    return { active: t.active, level: t.level, items };
  }

  /**
   * The technician adds a customer's device itself (web / app): device id,
   * kind and the customer's login email. The device must already be in that
   * account with that kind. Works at once (counts towards the quota), only
   * for that account's unit; the CMS sees who added it and can remove it.
   */
  async selfAdd(
    technicianUid: string,
    technicianEmail: string | null,
    body: { deviceId?: unknown; kind?: unknown; email?: unknown },
  ) {
    const t = await this.techModel
      .findOne({ uid: technicianUid })
      .lean()
      .exec();
    if (!t)
      throw new ForbiddenException('Tài khoản này không phải kỹ thuật viên');
    if (!t.active)
      throw new ForbiddenException('Vai trò kỹ thuật viên đang bị tạm khoá');

    const deviceId =
      typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    if (!ID_RE.test(deviceId) || deviceId.includes('-')) {
      throw new BadRequestException({
        message: 'Mã thiết bị không hợp lệ',
        errors: [
          {
            key: 'deviceId',
            message: 'Nhập mã thiết bị, ví dụ HybridControl0016',
          },
        ],
      });
    }
    const kind = body.kind as DeviceKind;
    if (!KINDS.includes(kind)) {
      throw new BadRequestException({
        message: 'Chọn loại thiết bị',
        errors: [{ key: 'kind', message: 'Chọn hybrid, hòa lưới hoặc bộ sạc' }],
      });
    }
    const email =
      typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
      throw new BadRequestException({
        message: 'Email tài khoản khách không hợp lệ',
        errors: [
          { key: 'email', message: 'Nhập email khách dùng để đăng nhập app' },
        ],
      });
    }

    // Rate limit (only the lookups count, not typos caught above).
    const now = Date.now();
    const tries = (this.selfAddTries.get(technicianUid) ?? []).filter(
      (x) => now - x < SELF_ADD_WINDOW_MS,
    );
    if (tries.length >= SELF_ADD_MAX) {
      throw new HttpException(
        'Thử quá nhiều lần, đợi 10 phút rồi thử lại',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    tries.push(now);
    this.selfAddTries.set(technicianUid, tries);
    if (this.selfAddTries.size > 10_000) this.selfAddTries.clear();

    // Same answer whether the email or the device is wrong: no way to learn
    // which emails have an account.
    const notFound = () =>
      new NotFoundException(
        `Không thấy thiết bị ${deviceId} (${KIND_LABEL[kind]}) trong tài khoản ${email}. Kiểm tra lại mã, loại và email khách đăng nhập app.`,
      );
    const ownerUid = await this.emails.uidForEmail(email);
    if (!ownerUid) throw notFound();
    const dev = await this.deviceModel
      .findOne({ userId: ownerUid, kind, deviceId }, { _id: 1 })
      .lean()
      .exec();
    if (!dev) throw notFound();

    const had = await this.assignModel
      .findOne({ technicianUid, deviceId })
      .lean()
      .exec();
    if (had) {
      if (ownerMatches(had, ownerUid)) {
        return { added: false, deviceId, kind, ownerEmail: email };
      }
      throw new ConflictException(
        `Mã ${deviceId} đã được gán cho bạn với một tài khoản khác. Liên hệ công ty để đổi.`,
      );
    }
    const used = await this.assignModel.countDocuments({ technicianUid });
    if (used >= t.maxDevices) {
      throw new BadRequestException(
        `Đã đủ hạn mức ${t.maxDevices} thiết bị. Liên hệ công ty để nâng hạn mức.`,
      );
    }
    await this.assignModel.create({
      technicianUid,
      deviceId,
      ownerUid,
      note: 'Kỹ thuật viên tự thêm',
      createdBy: `technician:${technicianEmail ?? technicianUid}`.slice(0, 200),
    });
    this.mqttCache.delete(technicianUid);
    return { added: true, deviceId, kind, ownerEmail: email };
  }

  // ======================= The customer's side (read only) =================

  /** Technicians servicing the customer's devices (no way to remove them). */
  async ofOwner(ownerUid: string) {
    const mine = await this.deviceModel
      .find({ userId: ownerUid }, { deviceId: 1, kind: 1 })
      .lean<{ deviceId: string; kind: DeviceKind }[]>()
      .exec();
    if (!mine.length) return [];
    const assigns = (
      await this.assignModel
        .find({ deviceId: { $in: mine.map((d) => d.deviceId) } })
        .lean()
        .exec()
    ).filter((a) => ownerMatches(a, ownerUid));
    if (!assigns.length) return [];
    const techs = await this.techModel
      .find({
        uid: { $in: [...new Set(assigns.map((a) => a.technicianUid))] },
        active: true,
      })
      .lean()
      .exec();
    const kindOf = new Map(mine.map((d) => [d.deviceId, d.kind]));
    return techs.map((t) => ({
      name: t.name,
      email: t.email,
      phone: t.phone,
      level: t.level,
      devices: assigns
        .filter((a) => a.technicianUid === t.uid)
        .map((a) => ({
          deviceId: a.deviceId,
          kind: kindOf.get(a.deviceId) ?? null,
        })),
    }));
  }

  // ======================= MQTT ACL =======================================

  /** Read-only MQTT topics of the devices this (app) account services. */
  async mqttPrefixesFor(technicianUid: string): Promise<string[]> {
    const hit = this.mqttCache.get(technicianUid);
    if (hit && Date.now() - hit.at < MQTT_CACHE_MS) return hit.v;
    const v: string[] = [];
    const t = await this.techModel
      .findOne({ uid: technicianUid, active: true }, { _id: 1 })
      .lean()
      .exec();
    if (t) {
      const assigns = await this.assignModel
        .find({ technicianUid }, { deviceId: 1, ownerUid: 1 })
        .lean()
        .exec();
      const byId = new Map(assigns.map((a) => [a.deviceId, a]));
      const ids = [...byId.keys()];
      const docs = ids.length
        ? await this.deviceModel
            .find(
              { deviceId: { $in: ids } },
              { userId: 1, kind: 1, deviceId: 1 },
            )
            .lean<DeviceRow[]>()
            .exec()
        : [];
      for (const d of docs) {
        const a = byId.get(d.deviceId);
        if (!a || !ownerMatches(a, d.userId)) continue;
        v.push(`${d.kind}/${d.userId}/${d.deviceId}/`);
        v.push(`devices/${d.kind}/${d.userId}/${d.deviceId}`);
      }
    }
    this.mqttCache.set(technicianUid, { at: Date.now(), v });
    if (this.mqttCache.size > 10_000) this.mqttCache.clear();
    return v;
  }

  // ======================= CMS ============================================

  private view(t: Technician & { _id?: unknown }, used: number) {
    return {
      id: (t._id as Types.ObjectId).toString(),
      uid: t.uid,
      email: t.email,
      name: t.name,
      phone: t.phone,
      maxDevices: t.maxDevices,
      level: t.level,
      active: t.active,
      note: t.note,
      createdBy: t.createdBy,
      createdAt: t.createdAt ?? null,
      used,
    };
  }

  async adminList() {
    const techs = await this.techModel
      .find()
      .sort({ createdAt: -1 })
      .lean()
      .exec();
    const counts = await this.assignModel
      .aggregate<{
        _id: string;
        n: number;
      }>([{ $group: { _id: '$technicianUid', n: { $sum: 1 } } }])
      .exec();
    const used = new Map(counts.map((c) => [c._id, c.n]));
    return techs.map((t) => this.view(t, used.get(t.uid) ?? 0));
  }

  private static clean(v: unknown, max: number): string | null {
    if (typeof v !== 'string') return null;
    const s = v.trim().slice(0, max);
    return s || null;
  }

  private static quota(v: unknown): number {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1 || n > 100_000) {
      throw new BadRequestException(
        'Hạn mức phải là số nguyên từ 1 đến 100000',
      );
    }
    return n;
  }

  /** Give the role to an app account, found by its email. */
  async adminCreate(body: Record<string, unknown>, admin: string | null) {
    const email = TechnicianService.clean(body.email, 200)?.toLowerCase();
    if (!email) throw new BadRequestException('Nhập email tài khoản app');
    const uid = await this.emails.uidForEmail(email);
    if (!uid)
      throw new NotFoundException('Không có tài khoản app nào dùng email này');
    if (await this.techModel.exists({ uid })) {
      throw new BadRequestException('Tài khoản này đã là kỹ thuật viên');
    }
    const level = body.level ?? 'control';
    if (!isTechnicianLevel(level))
      throw new BadRequestException('Quyền không hợp lệ');
    const t = await this.techModel.create({
      uid,
      email,
      name: TechnicianService.clean(body.name, 80),
      phone: TechnicianService.clean(body.phone, 30),
      maxDevices:
        body.maxDevices === undefined
          ? 500
          : TechnicianService.quota(body.maxDevices),
      level,
      active: true,
      note: TechnicianService.clean(body.note, 500),
      createdBy: admin,
    });
    return this.view(t.toObject(), 0);
  }

  private async byId(id: string) {
    if (!Types.ObjectId.isValid(id))
      throw new NotFoundException('Không tìm thấy kỹ thuật viên');
    const t = await this.techModel.findById(id).exec();
    if (!t) throw new NotFoundException('Không tìm thấy kỹ thuật viên');
    return t;
  }

  async adminUpdate(id: string, body: Record<string, unknown>) {
    const t = await this.byId(id);
    if (body.name !== undefined)
      t.name = TechnicianService.clean(body.name, 80);
    if (body.phone !== undefined)
      t.phone = TechnicianService.clean(body.phone, 30);
    if (body.note !== undefined)
      t.note = TechnicianService.clean(body.note, 500);
    if (body.maxDevices !== undefined)
      t.maxDevices = TechnicianService.quota(body.maxDevices);
    if (body.level !== undefined) {
      if (!isTechnicianLevel(body.level))
        throw new BadRequestException('Quyền không hợp lệ');
      t.level = body.level;
    }
    if (body.active !== undefined) t.active = !!body.active;
    await t.save();
    this.mqttCache.delete(t.uid);
    const used = await this.assignModel.countDocuments({
      technicianUid: t.uid,
    });
    return this.view(t.toObject(), used);
  }

  /** Remove the role and every device of this technician. */
  async adminRemove(id: string) {
    const t = await this.byId(id);
    const r = await this.assignModel.deleteMany({ technicianUid: t.uid });
    await t.deleteOne();
    this.mqttCache.delete(t.uid);
    return { removed: true, devices: r.deletedCount ?? 0 };
  }

  async adminDevices(id: string) {
    const t = await this.byId(id);
    return (await this.devices(t.uid)).items;
  }

  /**
   * Assign devices by id ("GTIControl1380-1396, HybridControl0016"). Ids not
   * in the database yet are kept (sold, not installed): they show up once a
   * customer adds the device. Quota = total devices of the technician.
   */
  async adminAddDevices(
    id: string,
    body: { ids?: unknown; note?: unknown; owner?: unknown },
    admin: string | null,
  ) {
    const t = await this.byId(id);
    const ownerUid = await this.resolveOwner(body.owner);
    const { ids, invalid } = parseDeviceIds(body.ids);
    if (!ids.length) {
      throw new BadRequestException(
        invalid.length
          ? `Mã không hợp lệ: ${invalid.slice(0, 10).join(', ')}`
          : 'Nhập mã thiết bị',
      );
    }
    const hadDocs = await this.assignModel
      .find(
        { technicianUid: t.uid, deviceId: { $in: ids } },
        { deviceId: 1, ownerUid: 1 },
      )
      .lean()
      .exec();
    const had = new Set(hadDocs.map((a) => a.deviceId));
    const fresh = ids.filter((d) => !had.has(d));
    const used = await this.assignModel.countDocuments({
      technicianUid: t.uid,
    });
    if (used + fresh.length > t.maxDevices) {
      throw new BadRequestException(
        `Vượt hạn mức: đang có ${used}, thêm ${fresh.length}, tối đa ${t.maxDevices} thiết bị`,
      );
    }
    const note = TechnicianService.clean(body.note, 200);
    if (fresh.length) {
      await this.assignModel.insertMany(
        fresh.map((deviceId) => ({
          technicianUid: t.uid,
          deviceId,
          ownerUid,
          note,
          createdBy: admin,
        })),
        { ordered: false },
      );
    }
    // Already assigned: an owner given now replaces the old one (narrows an
    // "any owner" assignment to the right unit, or moves it to another).
    // Without an owner nothing changes (re-adding a range never widens an
    // assignment; to do that, remove it and add it again).
    const changed = ownerUid
      ? hadDocs.filter((a) => (a.ownerUid ?? null) !== ownerUid)
      : [];
    if (changed.length) {
      await this.assignModel
        .updateMany(
          { _id: { $in: changed.map((a) => a._id) } },
          { $set: { ownerUid } },
        )
        .exec();
    }
    // Who has each id now: not installed yet, or several accounts with the
    // same id (then the admin should name the owner).
    const docs = await this.deviceModel
      .find({ deviceId: { $in: ids } }, { deviceId: 1, userId: 1 })
      .lean<{ deviceId: string; userId: string }[]>()
      .exec();
    const ownersOf = new Map<string, Set<string>>();
    for (const d of docs) {
      ownersOf.set(
        d.deviceId,
        (ownersOf.get(d.deviceId) ?? new Set()).add(d.userId),
      );
    }
    this.mqttCache.delete(t.uid);
    return {
      added: fresh.length,
      existing: had.size - changed.length,
      ownerChanged: changed.length,
      notInstalledYet: ownerUid ? [] : fresh.filter((d) => !ownersOf.has(d)),
      // Owner given but that account has no device with this id (yet).
      notOwnedBy: ownerUid
        ? ids.filter((d) => !ownersOf.get(d)?.has(ownerUid))
        : [],
      // No owner given and several accounts have this id: all of them are
      // visible to the technician until an owner is set.
      sharedIds: ownerUid
        ? []
        : ids.filter((d) => (ownersOf.get(d)?.size ?? 0) > 1),
      ownerUid,
      invalid,
    };
  }

  /** Owner typed in the CMS: a Firebase uid, or the account's email. */
  private async resolveOwner(v: unknown): Promise<string | null> {
    const s = TechnicianService.clean(v, 200);
    if (!s) return null;
    if (s.includes('@')) {
      const uid = await this.emails.uidForEmail(s.toLowerCase());
      if (!uid)
        throw new NotFoundException(
          'Không có tài khoản app nào dùng email này',
        );
      return uid;
    }
    if (!/^[A-Za-z0-9_-]{6,128}$/.test(s)) {
      throw new BadRequestException('userId chủ máy không hợp lệ');
    }
    return s;
  }

  async adminRemoveDevice(assignmentId: string) {
    if (!Types.ObjectId.isValid(assignmentId))
      throw new NotFoundException('Không tìm thấy');
    const a = await this.assignModel
      .findByIdAndDelete(assignmentId)
      .lean()
      .exec();
    if (!a) throw new NotFoundException('Không tìm thấy');
    this.mqttCache.delete(a.technicianUid);
    return { removed: true };
  }
}
