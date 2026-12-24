import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types } from 'mongoose';
import {
  CLIENT_DECISIONS,
  CLIENT_MODES,
  ClientAccessSettings,
  ClientAccessSettingsDocument,
  ClientChannel,
  ClientDecision,
  ClientMode,
  UnknownClient,
  UnknownClientDocument,
} from '../models/client-access.schema';
import { UserEmailService } from './user-email.service';

const KEY = 'main';
/** Every PM2 instance re-reads the CMS decisions this often. */
const REFRESH_MS = 10_000;
/** A client's "last seen" is written at most this often. */
const TOUCH_MS = 60_000;
/** New rows one account may create per hour and instance (random names). */
const MAX_NEW_PER_HOUR = 20;
const MAX_NAME = 200;
const NO_NAME = '(không có tên)';

/**
 * Our own clients. MQTT: client id set by the Flutter app
 * ("flutter_inverter_<ms>") and the web ("web_<hex>"). API: User-Agent of
 * Dart / the phone OS and of browsers (same rule as auditCtx).
 * These names can be faked: this stops clients that don't try to hide.
 */
export function isOwnClient(channel: ClientChannel, name: string): boolean {
  return channel === 'mqtt'
    ? /^(?:flutter_inverter_|web_)/.test(name)
    : /^mozilla\/|dart|okhttp|cfnetwork|flutter/i.test(name);
}

/** Device id in an MQTT topic or an /api/user/... path, if there is one. */
export function deviceIdIn(
  channel: ClientChannel,
  where: string,
): string | null {
  const m =
    channel === 'mqtt'
      ? /^(?:devices\/)?(?:inverter|charger|hybrid)\/[^/]+\/([^/+#]+)/.exec(
          where,
        )
      : /^\/api\/user\/(?:devices|chargers|hybrids)\/([^/?]+)/.exec(where);
  return m && m[1] !== 'firmware' && m[1] !== 'claim'
    ? m[1].slice(0, 100)
    : null;
}

/**
 * Unknown clients on customers' app accounts: lists them, and refuses them
 * when the CMS says so. Default (mode "watch", no decision): nothing is
 * refused. Decisions are kept in memory; when the database can't be read the
 * last known ones stay, and before the first read everything is allowed.
 */
@Injectable()
export class ClientAccessService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ClientAccessService.name);
  private mode: ClientMode = 'watch';
  private decisions = new Map<string, ClientDecision>();
  private readonly touched = new Map<string, number>();
  private readonly newRows = new Map<string, { at: number; n: number }>();
  private namesSeenAt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @InjectModel(UnknownClient.name)
    private readonly clients: Model<UnknownClientDocument>,
    @InjectModel(ClientAccessSettings.name)
    private readonly settings: Model<ClientAccessSettingsDocument>,
    private readonly emails: UserEmailService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private static key(c: ClientChannel, name: string, uid: string): string {
    return JSON.stringify([c, name, uid]);
  }

  async refresh(): Promise<void> {
    try {
      const [s, rows] = await Promise.all([
        this.settings.findOne({ key: KEY }).lean().exec(),
        this.clients
          .find({ decision: { $ne: 'default' } })
          .select({ channel: 1, client: 1, userId: 1, decision: 1 })
          .lean()
          .exec(),
      ]);
      this.mode = s?.mode === 'block' ? 'block' : 'watch';
      this.decisions = new Map(
        rows.map((r) => [
          ClientAccessService.key(r.channel, r.client, r.userId),
          r.decision,
        ]),
      );
    } catch (e) {
      this.logger.warn(`refresh: ${(e as Error).message}`);
    }
  }

  private refused(decision: ClientDecision): boolean {
    return (
      decision === 'block' || (decision === 'default' && this.mode === 'block')
    );
  }

  /**
   * May this client use the account? Unknown clients are noted on the way.
   * MQTT without a client id (broker plugin doesn't send it): always allowed,
   * there is nothing to judge.
   */
  allows(
    channel: ClientChannel,
    rawName: string | undefined | null,
    userId: string,
    where = '',
  ): boolean {
    let name = typeof rawName === 'string' ? rawName.trim() : '';
    if (channel === 'mqtt') {
      if (!name) return true;
      this.noteNames();
    }
    name = (name || NO_NAME).slice(0, MAX_NAME);
    if (isOwnClient(channel, name)) return true;
    const key = ClientAccessService.key(channel, name, userId);
    this.touch(key, channel, name, userId, where);
    return !this.refused(this.decisions.get(key) ?? 'default');
  }

  private noteNames(): void {
    const now = Date.now();
    if (now - this.namesSeenAt < 3600_000) return;
    this.namesSeenAt = now;
    this.settings
      .updateOne(
        { key: KEY },
        { $set: { mqttNamesSeenAt: new Date(now) } },
        { upsert: true },
      )
      .exec()
      .catch(() => {});
  }

  private touch(
    key: string,
    channel: ClientChannel,
    client: string,
    userId: string,
    where: string,
  ): void {
    const now = Date.now();
    if (now - (this.touched.get(key) ?? 0) < TOUCH_MS) return;
    if (this.touched.size > 5000) this.touched.clear();
    this.touched.set(key, now);
    void this.save(channel, client, userId, where, new Date(now)).catch((e) =>
      this.logger.warn(`save: ${(e as Error).message}`),
    );
  }

  private async save(
    channel: ClientChannel,
    client: string,
    userId: string,
    where: string,
    at: Date,
  ): Promise<void> {
    const id = { channel, client, userId };
    const deviceId = deviceIdIn(channel, where);
    const set = {
      lastSeenAt: at,
      ...(deviceId ? { lastDeviceId: deviceId } : {}),
    };
    const res = await this.clients.updateOne(id, { $set: set }).exec();
    if (res.matchedCount) return;

    const n = this.newRows.get(userId);
    if (!n || at.getTime() - n.at > 3600_000) {
      if (this.newRows.size > 5000) this.newRows.clear();
      this.newRows.set(userId, { at: at.getTime(), n: 1 });
    } else if (++n.n > MAX_NEW_PER_HOUR) {
      return;
    }
    await this.clients
      .updateOne(
        id,
        { $set: set, $setOnInsert: { firstSeenAt: at, decision: 'default' } },
        { upsert: true },
      )
      .exec();
    this.logger.log(`Unknown ${channel} client "${client}" on ${userId}`);
  }

  // ---- CMS ------------------------------------------------------------------

  async adminList() {
    const [s, rows] = await Promise.all([
      this.settings.findOne({ key: KEY }).lean().exec(),
      this.clients.find().sort({ lastSeenAt: -1 }).limit(500).lean().exec(),
    ]);
    const mode: ClientMode = s?.mode === 'block' ? 'block' : 'watch';
    const withOwners = await this.emails.withOwners(
      rows.map((r) => ({
        id: (r._id as Types.ObjectId).toString(),
        channel: r.channel,
        client: r.client,
        userId: r.userId,
        decision: r.decision,
        blocked:
          r.decision === 'block' ||
          (r.decision === 'default' && mode === 'block'),
        lastDeviceId: r.lastDeviceId ?? null,
        firstSeenAt: r.firstSeenAt,
        lastSeenAt: r.lastSeenAt,
        decidedBy: r.decidedBy ?? null,
        decidedAt: r.decidedAt ?? null,
      })),
    );
    return {
      mode,
      modeBy: s?.modeBy ?? null,
      modeAt: s?.modeAt ?? null,
      mqttNamesSeenAt: s?.mqttNamesSeenAt ?? null,
      clients: withOwners,
    };
  }

  async adminSetMode(mode: unknown, by: string | null) {
    if (!CLIENT_MODES.includes(mode as ClientMode)) {
      throw new BadRequestException('mode phải là watch hoặc block');
    }
    await this.settings
      .updateOne(
        { key: KEY },
        { $set: { mode, modeBy: by, modeAt: new Date() } },
        { upsert: true },
      )
      .exec();
    this.logger.warn(`Unknown clients: mode "${String(mode)}" by ${by ?? '?'}`);
    await this.refresh();
    return this.adminList();
  }

  async adminDecide(id: string, decision: unknown, by: string | null) {
    if (!CLIENT_DECISIONS.includes(decision as ClientDecision)) {
      throw new BadRequestException(
        'decision phải là default, block hoặc allow',
      );
    }
    if (!isValidObjectId(id)) throw new NotFoundException('Không tìm thấy');
    const row = await this.clients
      .findByIdAndUpdate(id, {
        $set: { decision, decidedBy: by, decidedAt: new Date() },
      })
      .lean()
      .exec();
    if (!row) throw new NotFoundException('Không tìm thấy');
    this.logger.warn(
      `Unknown client "${row.client}" on ${row.userId}: ${String(decision)} by ${by ?? '?'}`,
    );
    await this.refresh();
    return this.adminList();
  }
}
