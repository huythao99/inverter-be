import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { DeviceViewerService } from './device-viewer.service';
import { TechnicianService } from './technician.service';
import { ClientAccessService } from './client-access.service';
import {
  HASS_STATE_ROOT,
  hassEnabled,
  hassPrefixFor,
} from '../hass/hass-discovery';
import { InjectModel } from '@nestjs/mongoose';
import { ConfigService } from '@nestjs/config';
import { Model } from 'mongoose';
import * as crypto from 'crypto';
import {
  MqttCredential,
  MqttCredentialDocument,
} from '../models/mqtt-credential.schema';

/**
 * Topics the shared legacy device account (MQTT_LEGACY_USERNAME, "giabao") may
 * use once it is no longer a superuser: per-device topics of ONE user,
 * `inverter|charger/<uid>/<deviceId|+>/<...>` and
 * `devices/inverter|charger/<uid>/<deviceId|+>`. The `+` in the device slot is
 * what old app/web builds subscribe for their device list; the uid is always
 * explicit. `#`, a `+` for the uid, `$SYS`, `homeassistant/...` are refused, so
 * a leaked copy of the password can no longer harvest every customer's data.
 */
const LEGACY_TOPIC =
  /^(?:(?:inverter|charger)\/[^/+#]+\/(?:[^/+#]+|\+)\/[^+#]+|devices\/(?:inverter|charger)\/[^/+#]+\/(?:[^/+#]+|\+))$/;

/**
 * Device command topics ({inverter,charger,hybrid}/<uid>/<id>/cmd/...): only
 * the server writes them and only the device reads them. A hybrid cmd/action
 * can carry the advanced-menu password, so app / CMS accounts never get them
 * (also refused per message when they subscribe with "#").
 */
export function isDeviceCmdTopic(topic: string): boolean {
  return (
    typeof topic === 'string' &&
    /^(?:inverter|charger|hybrid)\/[^/]+\/[^/]+\/cmd\//.test(topic)
  );
}

/** hybrid/<uid>/<id>/raw (the UART debug log), or a filter ending in it. */
export function isRawLogTopic(topic: string): boolean {
  return typeof topic === 'string' && /^hybrid\/[^/]+\/[^/]+\/raw$/.test(topic);
}

/**
 * HYBRID_EXCLUSIVE_OWNER=1: one owner per hybrid id (adding a unit moves it
 * away from any other account, one broker account hyb_<id>). Off (default,
 * TEMPORARY while duplicate ids from the flashing counter are around): the
 * same id may live in several accounts, each with its own broker account.
 */
export function hybridExclusiveOwner(): boolean {
  return process.env.HYBRID_EXCLUSIVE_OWNER === '1';
}

export function legacyTopicAllowed(topic: string): boolean {
  return typeof topic === 'string' && LEGACY_TOPIC.test(topic);
}

@Injectable()
export class MqttAuthService implements OnModuleInit {
  private readonly logger = new Logger(MqttAuthService.name);
  private readonly encryptionKey: string;
  private readonly superusers: string[];
  private readonly superuserPassword: string;
  // Shared account baked into old firmware/app builds. Enabled only when
  // MQTT_LEGACY_PASSWORD is set; it must then NOT be in MQTT_SUPERUSERS.
  private readonly legacyUsername: string;
  private readonly legacyPassword: string;

  constructor(
    @InjectModel(MqttCredential.name)
    private mqttCredentialModel: Model<MqttCredentialDocument>,
    private configService: ConfigService,
    @Optional() private readonly deviceViewers?: DeviceViewerService,
    @Optional() private readonly technicians?: TechnicianService,
    @Optional() private readonly clientAccess?: ClientAccessService,
  ) {
    this.encryptionKey = this.configService.get<string>(
      'MQTT_AUTH_SECRET',
      'K8mN2pQ7vX4bE9fH3gJ6kL1mP5sT8wZ2',
    );
    // Superusers can read/write all topics (comma-separated list)
    const superuserList = this.configService.get<string>(
      'MQTT_SUPERUSERS',
      'giabao',
    );
    this.superusers = superuserList.split(',').map((u) => u.trim());

    // Superuser password (for static superuser auth)
    this.superuserPassword = this.configService.get<string>(
      'MQTT_SUPERUSER_PASSWORD',
      '',
    );

    this.legacyUsername = this.configService.get<string>(
      'MQTT_LEGACY_USERNAME',
      'giabao',
    );
    this.legacyPassword = this.configService.get<string>(
      'MQTT_LEGACY_PASSWORD',
      '',
    );
    if (this.legacyPassword && this.superusers.includes(this.legacyUsername)) {
      this.logger.warn(
        `MQTT_LEGACY_USERNAME "${this.legacyUsername}" is also in MQTT_SUPERUSERS: it keeps full access`,
      );
    }
  }

  // lastUsedAt of an 'ha' account = "Home Assistant is connected". Written at
  // most once a minute per account (ACL checks come per topic/message).
  private readonly haTouched = new Map<string, number>();
  private touchHa(id: string): void {
    const now = Date.now();
    if (now - (this.haTouched.get(id) ?? 0) < 60_000) return;
    this.haTouched.set(id, now);
    if (this.haTouched.size > 5000) this.haTouched.clear();
    this.mqttCredentialModel
      .updateOne({ _id: id }, { lastUsedAt: new Date() })
      .exec()
      .catch(() => {});
  }

  private isLegacy(username: string): boolean {
    return (
      !!this.legacyPassword &&
      username === this.legacyUsername &&
      !this.superusers.includes(username)
    );
  }

  private static sameSecret(a: string, b: string): boolean {
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
  }

  /**
   * Generate a secure random password
   */
  private generatePassword(length: number = 16): string {
    const chars =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let password = '';
    const randomBytes = crypto.randomBytes(length);
    for (let i = 0; i < length; i++) {
      password += chars[randomBytes[i] % chars.length];
    }
    return password;
  }

  /**
   * Generate a unique MQTT username from userId
   */
  private generateMqttUsername(userId: string): string {
    // Take first 8 chars of userId and add prefix
    const shortId = userId.substring(0, 8);
    return `ha_${shortId}`;
  }

  /**
   * Hash password using SHA256
   */
  private hashPassword(password: string): string {
    return crypto.createHash('sha256').update(password).digest('hex');
  }

  /**
   * Encrypt password for storage (can be decrypted for display)
   */
  private encryptPassword(password: string): string {
    const iv = crypto.randomBytes(16);
    const key = crypto.createHash('sha256').update(this.encryptionKey).digest();
    const cipher = crypto.createCipheriv('aes-256-cbc', key, iv);
    let encrypted = cipher.update(password, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    return iv.toString('hex') + ':' + encrypted;
  }

  /**
   * Decrypt password for display to user
   */
  private decryptPassword(encryptedPassword: string): string {
    try {
      const [ivHex, encrypted] = encryptedPassword.split(':');
      const iv = Buffer.from(ivHex, 'hex');
      const key = crypto
        .createHash('sha256')
        .update(this.encryptionKey)
        .digest();
      const decipher = crypto.createDecipheriv('aes-256-cbc', key, iv);
      let decrypted = decipher.update(encrypted, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch (error) {
      this.logger.error('Failed to decrypt password', error);
      return '';
    }
  }

  /**
   * Credentials created before `kind` existed are Home Assistant ones; the old
   * unique index on userId alone would block a second (app) credential.
   */
  async onModuleInit() {
    try {
      await this.mqttCredentialModel
        .updateMany({ kind: { $exists: false } }, { $set: { kind: 'ha' } })
        .exec();
      // Only the old UNIQUE one: the schema declares a plain userId_1 index
      // (same name), which must survive restarts.
      const idx = await this.mqttCredentialModel.collection.indexes();
      if (idx.find((i) => i.name === 'userId_1')?.unique) {
        await this.mqttCredentialModel.collection.dropIndex('userId_1');
        await this.mqttCredentialModel.createIndexes();
        this.logger.log(
          'Dropped old unique index userId_1 on MQTT credentials',
        );
      }
    } catch {
      // index already gone (fresh install / already migrated)
    }
    // {userId, kind} became partial (device accounts: many per user). An old
    // full unique index would reject a user's second charger: rebuild it.
    try {
      const indexes = await this.mqttCredentialModel.collection.indexes();
      const old = indexes.find((i) => i.name === 'userId_1_kind_1');
      if (old && !old.partialFilterExpression) {
        await this.mqttCredentialModel.collection.dropIndex('userId_1_kind_1');
        await this.mqttCredentialModel.createIndexes();
        this.logger.log('Rebuilt userId_1_kind_1 as a partial unique index');
      }
    } catch (err) {
      this.logger.error(
        `MQTT credential index migration failed: ${(err as Error).message}`,
      );
    }
  }

  /** Broker username of a charger's own account. */
  static chargerUsername(deviceId: string): string {
    return `chg_${deviceId}`;
  }

  /** Broker username of a hybrid's own account. */
  static hybridUsername(deviceId: string, userId?: string): string {
    if (userId && !hybridExclusiveOwner()) {
      // Shared ids (HYBRID_EXCLUSIVE_OWNER off): one account per owner, so
      // two units carrying the same id (duplicate numbering) don't take each
      // other's account. Short stable hash of the uid (account name <= 63).
      const h = crypto.createHash('sha256').update(userId).digest('hex');
      return `hyb_${deviceId}_${h.slice(0, 8)}`;
    }
    return `hyb_${deviceId}`;
  }

  /** Same as issueChargerCredentials, for a hybrid (kind 'hybrid'). */
  async issueHybridCredentials(
    userId: string,
    deviceId: string,
  ): Promise<{ username: string; password: string }> {
    const username = MqttAuthService.hybridUsername(deviceId, userId);
    // This owner's account under another name (older scheme): replaced.
    await this.mqttCredentialModel
      .deleteMany({
        kind: 'hybrid',
        deviceId,
        userId,
        mqttUsername: { $ne: username },
      })
      .exec();
    return this.issueDeviceCredentials('hybrid', username, userId, deviceId);
  }

  /**
   * Check a device's own broker account (kind charger / hybrid), used to
   * authenticate the device's HTTP calls (Basic auth, same user/password as
   * MQTT). Returns the owner + device of the account, or null.
   */
  async verifyDeviceCredentials(
    kind: 'charger' | 'hybrid',
    username: string,
    password: string,
  ): Promise<{ userId: string; deviceId: string } | null> {
    if (!username || !password) return null;
    const cred = await this.mqttCredentialModel
      .findOne({ mqttUsername: username, kind, isActive: true })
      .lean()
      .exec();
    if (!cred?.deviceId) return null;
    const a = Buffer.from(cred.mqttPasswordHash, 'hex');
    const b = Buffer.from(this.hashPassword(password), 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    return { userId: cred.userId, deviceId: cred.deviceId };
  }

  /** Same as revokeChargerCredentials, for a hybrid. */
  async revokeHybridCredentials(
    deviceId: string,
    userId?: string,
  ): Promise<void> {
    // Every account of this device (both name schemes), of one owner if given.
    const filter: Record<string, string> = { kind: 'hybrid', deviceId };
    if (userId) filter.userId = userId;
    const res = await this.mqttCredentialModel.deleteMany(filter).exec();
    if (res.deletedCount) {
      this.logger.log(`Revoked MQTT account of hybrid ${deviceId}`);
    }
  }

  /**
   * Issue (or re-issue) the broker account of one charger, owned by userId.
   * A new random password replaces any previous one, so the old owner / an
   * earlier provisioning can no longer connect. The password is returned once
   * (to the device) and only its hash is needed afterwards.
   */
  async issueChargerCredentials(
    userId: string,
    deviceId: string,
  ): Promise<{ username: string; password: string }> {
    return this.issueDeviceCredentials(
      'charger',
      MqttAuthService.chargerUsername(deviceId),
      userId,
      deviceId,
    );
  }

  private async issueDeviceCredentials(
    kind: 'charger' | 'hybrid',
    mqttUsername: string,
    userId: string,
    deviceId: string,
  ): Promise<{ username: string; password: string }> {
    const password = this.generatePassword(32);
    await this.mqttCredentialModel.findOneAndUpdate(
      { mqttUsername },
      {
        userId,
        kind,
        deviceId,
        mqttUsername,
        mqttPasswordHash: this.hashPassword(password),
        // Never shown to anyone: store a random value, not the password.
        mqttPasswordEncrypted: this.encryptPassword(
          crypto.randomBytes(16).toString('hex'),
        ),
        isActive: true,
        updatedAt: new Date(),
      },
      { upsert: true, new: true },
    );
    this.logger.log(`Issued MQTT account ${mqttUsername} for user ${userId}`);
    return { username: mqttUsername, password };
  }

  /**
   * Delete a charger's broker account (device removed). With userId, only if
   * it still belongs to that user (a newer owner keeps theirs). Mosquitto
   * caches auth results (go-auth cache), so the device is cut off within
   * that cache time.
   */
  async revokeChargerCredentials(
    deviceId: string,
    userId?: string,
  ): Promise<void> {
    const filter: Record<string, string> = {
      mqttUsername: MqttAuthService.chargerUsername(deviceId),
      kind: 'charger',
    };
    if (userId) filter.userId = userId;
    const res = await this.mqttCredentialModel.deleteOne(filter).exec();
    if (res.deletedCount) {
      this.logger.log(`Revoked MQTT account of charger ${deviceId}`);
    }
  }

  /** Read-only broker account of a user's mobile app + web (kind 'app'). */
  async getOrCreateClientCredentials(
    userId: string,
  ): Promise<{ username: string; password: string }> {
    return this.getOrCreateKind(userId, 'app', `app_${userId}`);
  }

  /** Read-only broker account of the CMS live view (kind 'cms'). */
  async getOrCreateCmsCredentials(): Promise<{
    username: string;
    password: string;
  }> {
    return this.getOrCreateKind('__cms__', 'cms', 'cms_viewer');
  }

  private async getOrCreateKind(
    userId: string,
    kind: 'app' | 'cms',
    mqttUsername: string,
  ): Promise<{ username: string; password: string }> {
    const existing = await this.mqttCredentialModel
      .findOne({ userId, kind, isActive: true })
      .exec();
    if (existing) {
      const password = this.decryptPassword(existing.mqttPasswordEncrypted);
      if (password) return { username: existing.mqttUsername, password };
    }
    const password = this.generatePassword(24);
    const credential = await this.mqttCredentialModel.findOneAndUpdate(
      { userId, kind },
      {
        userId,
        kind,
        mqttUsername,
        mqttPasswordHash: this.hashPassword(password),
        mqttPasswordEncrypted: this.encryptPassword(password),
        isActive: true,
        updatedAt: new Date(),
      },
      { upsert: true, new: true },
    );
    this.logger.log(`Generated MQTT ${kind} credentials for ${userId}`);
    return { username: credential.mqttUsername, password };
  }

  /**
   * Generate or get existing credentials for a user
   */
  async getOrCreateCredentials(
    userId: string,
  ): Promise<MqttCredentialDocument> {
    const existingCredential = await this.mqttCredentialModel
      .findOne({ userId, kind: 'ha', isActive: true })
      .exec();

    if (existingCredential) {
      return existingCredential;
    }

    return this.generateCredentials(userId);
  }

  /**
   * Generate new credentials for a user
   */
  async generateCredentials(userId: string): Promise<MqttCredentialDocument> {
    const password = this.generatePassword();
    const mqttUsername = this.generateMqttUsername(userId);

    // Check if username already exists (collision)
    const existing = await this.mqttCredentialModel
      .findOne({ mqttUsername })
      .exec();

    // If exists for different user, add random suffix
    const finalUsername =
      existing && existing.userId !== userId
        ? `${mqttUsername}_${crypto.randomBytes(2).toString('hex')}`
        : mqttUsername;

    const credential = await this.mqttCredentialModel.findOneAndUpdate(
      { userId, kind: 'ha' },
      {
        userId,
        kind: 'ha',
        mqttUsername: finalUsername,
        mqttPasswordHash: this.hashPassword(password),
        mqttPasswordEncrypted: this.encryptPassword(password),
        isActive: true,
        updatedAt: new Date(),
      },
      { upsert: true, new: true },
    );

    this.logger.log(`Generated MQTT credentials for user: ${userId}`);
    return credential;
  }

  /**
   * Regenerate password for existing user
   */
  async regeneratePassword(userId: string): Promise<MqttCredentialDocument> {
    const credential = await this.mqttCredentialModel
      .findOne({ userId, kind: 'ha' })
      .exec();

    if (!credential) {
      return this.generateCredentials(userId);
    }

    const newPassword = this.generatePassword();

    credential.mqttPasswordHash = this.hashPassword(newPassword);
    credential.mqttPasswordEncrypted = this.encryptPassword(newPassword);
    credential.updatedAt = new Date();
    await credential.save();

    this.logger.log(`Regenerated MQTT password for user: ${userId}`);
    return credential;
  }

  /**
   * Validate MQTT credentials (called by Mosquitto auth plugin)
   */
  async validateCredentials(
    username: string,
    password: string,
  ): Promise<boolean> {
    // Check if it's a superuser with static password
    if (this.superusers.includes(username) && this.superuserPassword) {
      if (password === this.superuserPassword) {
        this.logger.debug(`MQTT auth success: superuser - ${username}`);
        return true;
      }
    }

    // Shared legacy device account (restricted ACL, see legacyTopicAllowed).
    if (this.isLegacy(username)) {
      const ok = MqttAuthService.sameSecret(
        password ?? '',
        this.legacyPassword,
      );
      if (!ok) this.logger.debug(`MQTT auth failed: bad legacy password`);
      return ok;
    }

    // Check database credentials
    const credential = await this.mqttCredentialModel
      .findOne({ mqttUsername: username, isActive: true })
      .exec();

    if (!credential) {
      this.logger.debug(`MQTT auth failed: username not found - ${username}`);
      return false;
    }

    const passwordHash = this.hashPassword(password);
    const isValid = credential.mqttPasswordHash === passwordHash;

    if (isValid) {
      // Update last used timestamp (non-blocking)
      this.mqttCredentialModel
        .updateOne({ _id: credential._id }, { lastUsedAt: new Date() })
        .exec()
        .catch(() => {});
    } else {
      this.logger.debug(`MQTT auth failed: invalid password - ${username}`);
    }

    return isValid;
  }

  /**
   * Check if user can access a topic (ACL check)
   * Called by Mosquitto auth plugin
   */
  async checkAcl(
    username: string,
    topic: string,
    access: 'read' | 'write' | 'subscribe',
    clientId?: string,
  ): Promise<boolean> {
    // Legacy shared account: exact per-device topics only, no DB lookup.
    if (this.isLegacy(username)) {
      if (legacyTopicAllowed(topic)) return true;
      this.logger.debug(`ACL denied (legacy): ${access} ${topic}`);
      return false;
    }

    const credential = await this.mqttCredentialModel
      .findOne({ mqttUsername: username, isActive: true })
      .exec();

    if (!credential) {
      return false;
    }

    const userId = credential.userId;
    const kind = credential.kind ?? 'ha';

    // Charger / hybrid device account: only its own topics, fixed direction.
    if (kind === 'charger' || kind === 'hybrid') {
      if (!credential.deviceId) return false;
      const base = `${kind}/${userId}/${credential.deviceId}/`;
      const publishes = ['data', 'status', 'ota/status'];
      const receives = ['firmware/update', 'cmd/settings', 'blacklist'];
      if (kind === 'hybrid') {
        receives.push('cmd/action', 'stm/update');
        publishes.push('raw', 'stm/ota/status'); // raw: UART debug log (CMS)
      }
      const allowed = access === 'write' ? publishes : receives;
      if (allowed.some((t) => topic === base + t)) return true;
      this.logger.debug(`ACL denied: ${username} cannot ${access} ${topic}`);
      return false;
    }

    // App/web and CMS accounts only ever read (commands go through the API).
    if (kind === 'app' || kind === 'cms') {
      if (access === 'write') return false;
      // Not our app / web (e.g. a third-party display) and blocked in the CMS.
      // Checked here and not at login: the plugin caches a refused login per
      // username + password, which would lock out the customer's own app too.
      if (
        kind === 'app' &&
        this.clientAccess &&
        !this.clientAccess.allows('mqtt', clientId, userId, topic)
      ) {
        this.logger.debug(`ACL denied (unknown client): ${username} ${topic}`);
        return false;
      }
      // UART debug log (hybrid .../raw): CMS only. It shows the raw STM32
      // protocol, incl. lock commands; owners and shared viewers never get it
      // (also refused per message when they subscribe with "#").
      if (isDeviceCmdTopic(topic)) {
        this.logger.debug(`ACL denied (cmd): ${username} ${access} ${topic}`);
        return false;
      }
      if (kind === 'app' && isRawLogTopic(topic)) {
        this.logger.debug(
          `ACL denied (raw log): ${username} ${access} ${topic}`,
        );
        return false;
      }
      const prefixes =
        kind === 'cms'
          ? ['inverter/', 'charger/', 'hybrid/', 'devices/']
          : [
              `inverter/${userId}/`,
              `charger/${userId}/`,
              `hybrid/${userId}/`,
              `devices/inverter/${userId}/`,
              `devices/charger/${userId}/`,
            ];
      // A topic filter must not widen the user part ("inverter/#" or
      // "inverter/+/..."): only own-prefix topics pass for kind 'app'.
      if (prefixes.some((p) => topic.startsWith(p))) return true;
      // Devices another user shared read-only with this (app) account:
      // exact device topics only ("owner/+/..." never matches a prefix).
      if (kind === 'app' && this.deviceViewers) {
        const shared = await this.deviceViewers.mqttPrefixesFor(userId);
        const hit = shared.some((p) =>
          p.endsWith('/') ? topic.startsWith(p) : topic === p,
        );
        if (hit && !topic.includes('#') && !topic.includes('+')) return true;
      }
      // Devices this (app) account services as a technician: same rule, read only.
      if (kind === 'app' && this.technicians) {
        const watched = await this.technicians.mqttPrefixesFor(userId);
        const hit = watched.some((p) =>
          p.endsWith('/') ? topic.startsWith(p) : topic === p,
        );
        if (hit && !topic.includes('#') && !topic.includes('+')) return true;
      }
      this.logger.debug(`ACL denied: ${username} cannot ${access} ${topic}`);
      return false;
    }

    // Home Assistant (kind 'ha', phase 1): read-only. Its own discovery
    // prefix (gti_<id>/...) and its own state topics (inverter_ha/<uid>/...).
    // Nothing is writable; a "+" or "#" can never widen the uid part because
    // both prefixes end with an explicit "/".
    if (kind === 'ha') {
      // Switched off server-wide: still accepted at login (a refused login
      // makes Home Assistant retry in a loop), but nothing is readable.
      if (!hassEnabled()) return false;
      this.touchHa(String(credential._id));
      if (access === 'write') return false;
      const own = [
        `${hassPrefixFor(credential.mqttUsername)}/`,
        `${HASS_STATE_ROOT}/${userId}/`,
      ];
      if (own.some((p) => topic.startsWith(p))) return true;
    }

    this.logger.debug(
      `ACL denied: ${username} cannot ${access} topic ${topic}`,
    );
    return false;
  }

  /** The Home Assistant account of a user, enabled or not. */
  async getHaCredential(
    userId: string,
  ): Promise<MqttCredentialDocument | null> {
    return this.mqttCredentialModel.findOne({ userId, kind: 'ha' }).exec();
  }

  /** Plain password of an account (shown to its owner only). */
  revealPassword(cred: Pick<MqttCredential, 'mqttPasswordEncrypted'>): string {
    return this.decryptPassword(cred.mqttPasswordEncrypted);
  }

  /** Turn the Home Assistant account on (created on first use). */
  async enableHa(userId: string): Promise<MqttCredentialDocument> {
    const cred = await this.getHaCredential(userId);
    if (!cred) return this.generateCredentials(userId);
    if (!cred.isActive) {
      cred.isActive = true;
      cred.updatedAt = new Date();
      await cred.save();
    }
    return cred;
  }

  /**
   * Revoke user's MQTT access
   */
  async revokeAccess(userId: string): Promise<void> {
    await this.mqttCredentialModel.updateOne(
      { userId, kind: 'ha' },
      { isActive: false, updatedAt: new Date() },
    );
    this.logger.log(`Revoked MQTT access for user: ${userId}`);
  }

  /**
   * Get credential by userId
   */
  async getCredentialByUserId(userId: string): Promise<MqttCredential | null> {
    return this.mqttCredentialModel
      .findOne({ userId, kind: 'ha', isActive: true })
      .exec();
  }

  /**
   * Get credential by MQTT username
   */
  async getCredentialByUsername(
    username: string,
  ): Promise<MqttCredential | null> {
    return this.mqttCredentialModel
      .findOne({ mqttUsername: username, isActive: true })
      .exec();
  }

  /**
   * Check if username is a superuser
   * Superusers can read/write all topics without ACL restrictions
   */
  async isSuperuser(username: string): Promise<boolean> {
    return this.superusers.includes(username);
  }

  /**
   * Get list of superusers
   */
  getSuperusers(): string[] {
    return [...this.superusers];
  }
}
