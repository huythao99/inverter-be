import {
  Injectable,
  Logger,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2, OnEvent } from '@nestjs/event-emitter';
import * as mqtt from 'mqtt';
import {
  BlacklistDeviceService,
  BLACKLIST_CHANGED_EVENT,
  BlacklistChangedPayload,
} from './blacklist-device.service';

/** 10-number frame (its last two numbers = energy of this frame). */
export function isEnergyFrame(value: string): boolean {
  const n = value.split('#').length;
  return n === 10 || n === 11; // 11 = trailing '#'
}

/** Telemetry frame with fewer than 10 numbers ("value":"a#b#...#h"). */
export function isShortFrame(message: string): boolean {
  const key = '"value":"';
  const start = message.indexOf(key);
  if (start === -1) return false;
  const end = message.indexOf('"', start + key.length);
  if (end === -1) return false;
  const value = message.substring(start + key.length, end);
  if (!value) return false;
  return value.split('#').length < 10;
}

@Injectable()
export class MqttService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MqttService.name);
  private client: mqtt.MqttClient;
  private isInitialized = false;
  // Rate-limit state: key ("data:uid-dev", "charger:uid-dev-data", ...) -> time
  // the last frame for that key was processed. Pruned by a timer (see
  // pruneLastProcessed), never on the message path.
  private lastProcessedAt = new Map<string, number>();
  private pruneTimer?: NodeJS.Timeout;
  // Entries idle longer than this are dropped. Must stay well above every
  // rate-limit window (2.5-5s) so pruning never changes which frames pass.
  private readonly RATE_ENTRY_TTL_MS = 60_000;
  // Failed reconnects since the last successful connect (logging only: the
  // client must NEVER give up - every command to the devices and all device
  // data ingestion go through this connection).
  private reconnectAttempts = 0;
  private lastDropLogAt = 0;
  // Backend processes at most one data frame per device every ~3s (DB writes,
  // 10-number energy accumulation, CMS). ESP32 firmware >= improve_read
  // publishes every 1s for the live view (apps read MQTT directly, so they
  // still get 1s); older firmware publishes every 3s. 2.5s accepts exactly
  // one frame per ~3s for BOTH (1s cadence -> t=0,3,6..; 3s cadence with
  // up to 0.5s jitter). Do NOT lower below ~2s: the 10-number format adds its
  // last two values once per accepted frame, so more accepted frames per
  // minute would inflate those devices' daily energy.
  private readonly DEVICE_RATE_LIMIT_MS = 2500;

  constructor(
    private configService: ConfigService,
    private eventEmitter: EventEmitter2,
    private blacklistDeviceService: BlacklistDeviceService,
  ) {}

  onModuleInit() {
    if (this.isInitialized) {
      return;
    }

    this.pruneTimer = setInterval(
      () => this.pruneLastProcessed(),
      this.RATE_ENTRY_TTL_MS,
    );
    this.pruneTimer.unref();

    // All instances connect so they can publish (e.g. sync commands to ESP32).
    // Only the primary instance subscribes to device topics to prevent duplicate
    // message processing and double totalA/totalA2 accumulation.
    const instanceId = process.env.NODE_APP_INSTANCE;
    const primaryInstanceId = process.env.MQTT_PRIMARY_INSTANCE || '0';
    const isPrimary =
      instanceId === undefined || instanceId === primaryInstanceId;

    setImmediate(() => {
      this.initializeMqttConnection(isPrimary);
    });

    this.isInitialized = true;
  }

  private initializeMqttConnection(isPrimary: boolean = true) {
    const mqttUrl = this.configService.get<string>(
      'MQTT_URL',
      'mqtt://test.mosquitto.org:1883',
    );
    const baseClientId = this.configService.get<string>(
      'MQTT_CLIENT_ID',
      'nestjs-app',
    );
    // Make clientId unique per cluster instance to prevent disconnection conflicts
    const clientId = `${baseClientId}-${process.pid}`;
    const username = this.configService.get<string>('MQTT_USERNAME');
    const password = this.configService.get<string>('MQTT_PASSWORD');

    const options: mqtt.IClientOptions = {
      clientId: clientId,
      keepalive: 60,
      reconnectPeriod: 5000,
      connectTimeout: 30000,
      clean: true,
    };

    if (username) {
      options.username = username;
    }
    if (password) {
      options.password = password;
    }

    this.client = mqtt.connect(mqttUrl, options);

    // Register message handler ONCE here (not in subscribeToInverterTopics)
    this.client.on('message', (topic, message) => {
      this.handleMessage(topic, message);
    });

    this.client.on('connect', () => {
      if (this.reconnectAttempts > 0) {
        this.logger.log(
          `MQTT reconnected as ${clientId} after ${this.reconnectAttempts} attempt(s)`,
        );
      } else {
        this.logger.log(`MQTT connected as ${clientId}`);
      }
      this.reconnectAttempts = 0;
      if (isPrimary) {
        this.subscribeToInverterTopics();
      }
    });

    // Log the first failure and then every 12th (~1 min at 5 s): visible in
    // `pm2 logs` without flooding it during a long broker outage.
    this.client.on('error', (err) => {
      if (this.reconnectAttempts % 12 === 0) {
        this.logger.warn(`MQTT error: ${err.message}`);
      }
    });

    this.client.on('reconnect', () => {
      this.reconnectAttempts++;
      if (this.reconnectAttempts === 1 || this.reconnectAttempts % 12 === 0) {
        this.logger.warn(
          `MQTT disconnected, reconnecting (attempt ${this.reconnectAttempts})`,
        );
      }
    });
  }

  // Only subscribe to topics - NO listener registration here
  private subscribeToInverterTopics() {
    const topics = [
      'inverter/+/+/data',
      'inverter/+/+/ota/status', // OTA firmware update status
      'inverter/+/+/stm/ota/status', // STM32 FOTA status (via the ESP32)
      'inverter/+/+/stm/info', // STM32 version report (a.b.c, b = voltage)
      'devices/inverter/+/+',
      'charger/+/+/data', // Charger telemetry/cfg/info
      'charger/+/+/status', // Charger heartbeat
      'charger/+/+/ota/status', // Charger OTA status
      'hybrid/+/+/data', // Hybrid $TLM / $CFG / $INFO / $NAK frames
      'hybrid/+/+/status', // Hybrid heartbeat
      'hybrid/+/+/ota/status', // Hybrid OTA status
      'hybrid/+/+/stm/ota/status', // Hybrid STM32 update progress
    ];
    topics.forEach((topic) => this.client.subscribe(topic));
  }

  // Global message handler - called from the single listener registered in init
  private handleMessage(topic: string, message: Buffer) {
    const topicParts = topic.split('/');

    if (topicParts.length < 4) return;

    // Charger is a separate firmware type on its own topic namespace:
    // charger/{uid}/{deviceId}/(data|status|ota/status)
    if (topic.startsWith('charger/')) {
      this.handleChargerTopic(topicParts, message, 'charger');
      return;
    }
    // Hybrid: own namespace, same framing as the charger (HINVLF v1 frames).
    if (topic.startsWith('hybrid/')) {
      this.handleChargerTopic(topicParts, message, 'hybrid');
      return;
    }

    const isInverter = topic.startsWith('inverter/');
    const isDevice = topic.startsWith('devices/inverter/');
    if (!isInverter && !isDevice) return;

    const currentUid = isInverter ? topicParts[1] : topicParts[2];
    const wifiSsid = isInverter ? topicParts[2] : topicParts[3];

    if (this.blacklistDeviceService.isBlacklisted(wifiSsid, currentUid)) return;

    // STM32 (power board) FOTA through the ESP32 — no rate limiting:
    //   inverter/{uid}/{id}/stm/ota/status  { status, progress?, message? }
    //   inverter/{uid}/{id}/stm/info        { version: "a.b.c", crc32? }
    if (isInverter && topicParts[3] === 'stm') {
      this.handleStmMessage(currentUid, wifiSsid, topicParts, message);
      return;
    }

    // Handle OTA status messages (no rate limiting for OTA updates)
    // Topic format: inverter/{userId}/{deviceId}/ota/status
    if (isInverter && topicParts[3] === 'ota' && topicParts[4] === 'status') {
      const messageStr = message.toString();
      void this.handleOtaStatusMessage(currentUid, wifiSsid, messageStr);
      return;
    }

    // Separate rate-limit buckets for data and device-info messages, so a
    // device-info message can never swallow the next data frame.
    // 8-number frames (old STM32 boards, display only, no energy) get their
    // own bucket: they must never take the slot of a 10-number frame, whose
    // energy would then be lost.
    const messageStr = message.toString();
    const shortFrame =
      isInverter && topicParts[3] === 'data' && isShortFrame(messageStr);

    // 10-number frames carry the energy of THAT frame (already scaled by the
    // STM32): every one of them must be added, whatever the frame rate (1 s
    // to 10 s). So their energy goes out on its own event BEFORE the rate
    // limit below, which only thins the display/storage path.
    if (isInverter && topicParts[3] === 'data') {
      const value = this.extractStringValue(messageStr, '"value":"');
      if (value && isEnergyFrame(value)) {
        this.eventEmitter.emit('inverter.energy.received', {
          currentUid,
          wifiSsid,
          value,
        });
      }
    }
    const deviceKey = `${isInverter ? 'data' : 'dev'}${shortFrame ? '8' : ''}:${currentUid}-${wifiSsid}`;

    // Rate limit per device (see DEVICE_RATE_LIMIT_MS): one frame per ~3s for
    // display / storage / CMS. Energy of 10-number frames is not affected
    // (inverter.energy.received above).
    const now = Date.now();
    const lastProcessed = this.lastProcessedAt.get(deviceKey);
    if (lastProcessed && now - lastProcessed < this.DEVICE_RATE_LIMIT_MS) {
      return;
    }
    this.lastProcessedAt.set(deviceKey, now);

    if (isInverter && topicParts[3] === 'data') {
      void this.handleInverterMessage(currentUid, wifiSsid, 'data', messageStr);
    } else if (isDevice) {
      void this.handleDeviceMessage(currentUid, wifiSsid, messageStr);
    }
  }

  private handleInverterMessage(
    currentUid: string,
    wifiSsid: string,
    messageType: string,
    message: string,
  ) {
    if (messageType !== 'data') return;

    // Fast extraction using indexOf (faster than regex at scale)
    const value = this.extractStringValue(message, '"value":"');
    if (!value) return;
    const totalACapacity = this.extractNumberValue(
      message,
      '"totalACapacity":',
    );
    const totalA2Capacity = this.extractNumberValue(
      message,
      '"totalA2Capacity":',
    );

    this.eventEmitter.emit('inverter.data.received', {
      currentUid,
      wifiSsid,
      data: { value, totalACapacity, totalA2Capacity },
    });
  }

  // Route charger / hybrid topics: {ns}/{uid}/{deviceId}/(data|status|ota/status).
  // Emits `${ns}.data.received`, `${ns}.status.received`, `${ns}.ota.status.received`.
  private handleChargerTopic(
    topicParts: string[],
    message: Buffer,
    ns: 'charger' | 'hybrid',
  ) {
    const uid = topicParts[1];
    const deviceId = topicParts[2];
    const kind = topicParts[3];

    if (this.blacklistDeviceService.isBlacklisted(deviceId, uid)) return;

    // OTA status: no rate limiting (progress updates matter).
    if (kind === 'ota' && topicParts[4] === 'status') {
      try {
        const data = JSON.parse(message.toString()) as Record<string, unknown>;
        this.eventEmitter.emit(`${ns}.ota.status.received`, {
          userId: uid,
          deviceId,
          status: data.status,
          progress: data.progress,
          message: data.message,
          timestamp: new Date().toISOString(),
        });
      } catch {
        // Invalid JSON, ignore
      }
      return;
    }

    // Hybrid STM32 update progress: hybrid/{uid}/{id}/stm/ota/status.
    if (
      ns === 'hybrid' &&
      kind === 'stm' &&
      topicParts[4] === 'ota' &&
      topicParts[5] === 'status'
    ) {
      try {
        const data = JSON.parse(message.toString()) as Record<string, unknown>;
        this.eventEmitter.emit('stm.ota.status.received', {
          userId: uid,
          deviceId,
          kind: 'hybrid',
          status: typeof data.status === 'string' ? data.status : undefined,
          progress:
            typeof data.progress === 'number' ? data.progress : undefined,
          message: typeof data.message === 'string' ? data.message : undefined,
          timestamp: new Date().toISOString(),
        });
      } catch {
        // Invalid JSON, ignore
      }
      return;
    }

    if (kind !== 'data' && kind !== 'status') return;

    const payloadStr = message.toString();

    // Rate limit per device+kind: $TLM every 3 s, heartbeat every 5 s.
    // $CFG / $INFO / $NAK are rare and must never be dropped (they carry the
    // applied config and the reason a SET was refused).
    const throttled = kind === 'status' || payloadStr.startsWith('$TLM');
    if (throttled) {
      const rateKey = `${ns}:${uid}-${deviceId}-${kind}`;
      const now = Date.now();
      const windowMs = kind === 'data' ? 3000 : 5000;
      const last = this.lastProcessedAt.get(rateKey);
      if (last && now - last < windowMs) return;
      this.lastProcessedAt.set(rateKey, now);
    }

    if (kind === 'data') {
      // `data` is a RAW STM32 frame string ("$TYPE,KEY=VALUE,...*CRC"),
      // NOT JSON. Parse it here so both storage and WebSocket get a
      // decoded object.
      const parsed = this.parseChargerFrame(payloadStr);
      if (!parsed) return;
      this.eventEmitter.emit(`${ns}.data.received`, {
        userId: uid,
        deviceId,
        data: parsed,
      });
      return;
    }

    // `status` is JSON: { "status": "online" }
    let statusData: Record<string, unknown> = {};
    try {
      statusData = JSON.parse(payloadStr) as Record<string, unknown>;
    } catch {
      // Not JSON; fall back to online.
    }
    this.eventEmitter.emit(`${ns}.status.received`, {
      userId: uid,
      deviceId,
      status: (statusData.status as string) || 'online',
    });
  }

  // Parse a raw STM32 frame "$TYPE,KEY=VALUE,...*CRC" into { type, ...kv, raw }.
  // Returns null if it isn't a valid frame.
  private parseChargerFrame(raw: string): Record<string, string> | null {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (trimmed[0] !== '$') return null;
    const star = trimmed.lastIndexOf('*');
    const body = star === -1 ? trimmed.slice(1) : trimmed.slice(1, star);
    const parts = body.split(',');
    const type = parts.shift();
    if (!type) return null;
    const out: Record<string, string> = { type, raw: trimmed };
    for (const item of parts) {
      const eq = item.indexOf('=');
      if (eq === -1) continue;
      out[item.slice(0, eq)] = item.slice(eq + 1);
    }
    return out;
  }

  // Fast string extraction using indexOf (no regex)
  private extractStringValue(str: string, key: string): string | null {
    const start = str.indexOf(key);
    if (start === -1) return null;
    const valueStart = start + key.length;
    const valueEnd = str.indexOf('"', valueStart);
    if (valueEnd === -1) return null;
    return str.substring(valueStart, valueEnd);
  }

  // Fast number extraction using indexOf (no regex)
  private extractNumberValue(str: string, key: string): number {
    const start = str.indexOf(key);
    if (start === -1) return 0;
    const valueStart = start + key.length;
    let valueEnd = valueStart;
    while (valueEnd < str.length) {
      const c = str.charCodeAt(valueEnd);
      // 0-9 = 48-57, . = 46
      if ((c >= 48 && c <= 57) || c === 46) {
        valueEnd++;
      } else {
        break;
      }
    }
    const num = parseFloat(str.substring(valueStart, valueEnd));
    return Number.isNaN(num) ? 0 : num;
  }

  private handleDeviceMessage(
    currentUid: string,
    wifiSsid: string,
    message: string,
  ) {
    // Fast extraction using indexOf (no regex)
    const deviceName =
      this.extractStringValue(message, '"deviceName":"') || wifiSsid;

    this.eventEmitter.emit('device.message.received', {
      currentUid,
      wifiSsid,
      data: { deviceName },
    });
  }

  private handleStmMessage(
    userId: string,
    deviceId: string,
    topicParts: string[],
    message: Buffer,
  ) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(message.toString()) as Record<string, unknown>;
    } catch {
      return; // invalid JSON
    }
    if (topicParts[4] === 'ota' && topicParts[5] === 'status') {
      this.eventEmitter.emit('stm.ota.status.received', {
        userId,
        deviceId,
        status: typeof data.status === 'string' ? data.status : undefined,
        progress: typeof data.progress === 'number' ? data.progress : undefined,
        message: typeof data.message === 'string' ? data.message : undefined,
        timestamp: new Date().toISOString(),
      });
    } else if (topicParts[4] === 'info') {
      this.eventEmitter.emit('stm.info.received', { userId, deviceId, data });
    }
  }

  // Handle OTA status messages from devices
  // Topic format: inverter/{userId}/{deviceId}/ota/status
  // Expected payload: { status: 'installing' | 'success' | 'failed', progress?: number, message?: string }
  private handleOtaStatusMessage(
    userId: string,
    deviceId: string,
    message: string,
  ) {
    try {
      const data = JSON.parse(message);
      const status = data.status as string | undefined;
      const progress = data.progress as number | undefined;

      this.eventEmitter.emit('ota.status.received', {
        userId,
        deviceId,
        status,
        progress,
        message: data.message,
        timestamp: new Date().toISOString(),
      });
    } catch {
      // Invalid JSON payload, ignore
    }
  }

  /** Drop rate-limit entries of devices that stopped sending (runs every minute). */
  private pruneLastProcessed(now = Date.now()) {
    for (const [key, at] of this.lastProcessedAt) {
      if (now - at > this.RATE_ENTRY_TTL_MS) this.lastProcessedAt.delete(key);
    }
  }

  async onModuleDestroy() {
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = undefined;
    }
    try {
      if (this.client) {
        // Remove all listeners to prevent memory leaks
        this.client.removeAllListeners();

        this.lastProcessedAt.clear();

        // Gracefully close connection with timeout
        await Promise.race([
          this.client.endAsync(),
          new Promise((resolve) => setTimeout(resolve, 3000)), // 3 second timeout
        ]);
      }
    } catch {
      // Error closing MQTT connection - silent
    }
  }

  // Device events
  async emitDeviceAdded(userId: string, device: unknown) {
    const topic = `user/${userId}/device/added`;
    const payload = {
      userId,
      device,
      timestamp: new Date().toISOString(),
    };

    await this.publish(topic, payload);
  }

  async emitDeviceRemoved(userId: string, device: unknown) {
    const topic = `user/${userId}/device/removed`;
    const payload = {
      userId,
      device,
      timestamp: new Date().toISOString(),
    };

    await this.publish(topic, payload);
  }

  async emitDeviceUpdated(userId: string, device: unknown) {
    const topic = `user/${userId}/device/updated`;
    const payload = {
      userId,
      device,
      timestamp: new Date().toISOString(),
    };

    await this.publish(topic, payload);
  }

  // Setting and data events
  async emitSettingChanged(userId: string, deviceId: string, setting: unknown) {
    const topic = `user/${userId}/device/${deviceId}/setting/changed`;
    const payload = {
      userId,
      deviceId,
      setting,
      timestamp: new Date().toISOString(),
    };

    await this.publish(topic, payload);
  }

  async emitDataChanged(userId: string, deviceId: string, data: unknown) {
    const topic = `user/${userId}/device/${deviceId}/data/changed`;
    const payload = {
      userId,
      deviceId,
      data,
      timestamp: new Date().toISOString(),
    };

    await this.publish(topic, payload);
  }

  async emitDataAdded(userId: string, deviceId: string, data: unknown) {
    const topic = `user/${userId}/device/${deviceId}/data/added`;
    const payload = {
      userId,
      deviceId,
      data,
      timestamp: new Date().toISOString(),
    };

    await this.publish(topic, payload);
  }

  async emitShareValue(
    userId: string,
    deviceId: string,
    value: number,
  ): Promise<void> {
    await this.publish(`inverter/${userId}/${deviceId}/share`, { value });
  }

  async emitSyncSettings(userId: string, deviceId: string): Promise<void> {
    await this.publish(`inverter/${userId}/${deviceId}/cmd/settings`, {});
  }

  async emitSyncSchedule(userId: string, deviceId: string): Promise<void> {
    await this.publish(`inverter/${userId}/${deviceId}/cmd/schedule`, {});
  }

  // Grid-tie ("hoà lưới") on/off, retained so a device that is offline gets it
  // on reconnect. Firmware that knows the topic applies OFF above share,
  // schedule and setting (below the blacklist lock); older firmware ignores it.
  async emitGridTie(
    userId: string,
    deviceId: string,
    off: boolean,
  ): Promise<void> {
    await this.publishWithRetain(
      `inverter/${userId}/${deviceId}/cmd/grid-tie`,
      { off },
      true,
    );
  }

  // ESP32 <-> STM32 link protocol override (auto | new | legacy). Retained so
  // the device gets it on every reconnect; firmware keeps it in NVS. Returns
  // false when the broker is not connected (nothing was sent).
  async emitStmProtocol(
    userId: string,
    deviceId: string,
    mode: 'auto' | 'new' | 'legacy',
  ): Promise<boolean> {
    if (!this.isConnected()) return false;
    await this.publishWithRetain(
      `inverter/${userId}/${deviceId}/cmd/stm-protocol`,
      { mode },
      true,
    );
    return true;
  }

  // Remote reboot. QoS 1 and NOT retained: a retained restart would reboot the
  // device again every time it reconnects. The firmware also ignores commands
  // older than ~2 minutes (via `ts`) and during the first seconds after boot.
  async emitRestartDevice(
    userId: string,
    deviceId: string,
    payload: { requestId: string; source: string; ts: number },
  ): Promise<void> {
    await this.publish(`inverter/${userId}/${deviceId}/cmd/restart`, payload);
  }

  // ---- Charger triggers (separate namespace, retained per INTEGRATION doc) ----

  // Trigger: "setting changed, go pull it". Retained so a device that comes
  // online later re-syncs immediately.
  async emitSyncChargerSettings(
    userId: string,
    deviceId: string,
  ): Promise<void> {
    await this.publishWithRetain(
      `charger/${userId}/${deviceId}/cmd/settings`,
      {},
      true,
    );
  }

  // Clear the retained firmware/update trigger after OTA finishes so a rebooted
  // device doesn't receive it again and OTA forever.
  async clearChargerFirmwareUpdate(
    userId: string,
    deviceId: string,
  ): Promise<void> {
    await this.publishWithRetain(
      `charger/${userId}/${deviceId}/firmware/update`,
      '',
      true,
    );
  }

  // ---- Hybrid triggers (hybrid/{uid}/{deviceId}/..., retained) ----

  // "Setting changed, go pull it" (GET /api/hybrid-setting/data/...).
  async emitSyncHybridSettings(
    userId: string,
    deviceId: string,
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/cmd/settings`,
      {},
      true,
    );
  }

  // One-shot command to the STM32 (FAULT_RST / STOP / RUN). NOT retained: a
  // device that is offline must not run it later; the firmware also drops
  // one older than 120 s.
  // Advanced settings (§13): read now / every 1 s for `watch` s (max 60), or a
  // $SETADV with the menu password. NOT retained, never logged: the password
  // only lives in this one message (TLS to the broker and to the device).
  async emitHybridAdv(
    userId: string,
    deviceId: string,
    payload:
      | { cmd: 'ADV'; watch?: number }
      | { cmd: 'SETADV'; pw: string; set: string },
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/cmd/action`,
      { ...payload, ts: Date.now() },
      false,
    );
  }

  async emitHybridCommand(
    userId: string,
    deviceId: string,
    cmd: string,
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/cmd/action`,
      { cmd, ts: Date.now() },
      false,
    );
  }

  // One-shot settings change (protocol v1.1): the ESP32 sends this $SET once
  // (retrying BUSY for a while), then $CMD,SAVE. NOT retained: a device that
  // is offline does not apply an old change later; the firmware also drops
  // one older than 120 s. Firmware < 1.2 ignores it and uses cmd/settings.
  async emitHybridSet(
    userId: string,
    deviceId: string,
    set: string,
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/cmd/action`,
      { cmd: 'SET', set, ts: Date.now() },
      false,
    );
  }

  // Hourly PMAX / VEXP schedule (§14). NOT retained: the device reports the
  // version it runs ($SCHED VER) and the server re-sends when it differs, so
  // a device that was offline gets it when it is back.
  async emitHybridSchedule(
    userId: string,
    deviceId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/cmd/action`,
      { ...payload, ts: Date.now() },
      false,
    );
  }

  // Turn the UART debug log (hybrid/{uid}/{id}/raw) on for `minutes`
  // (0 = off). The device switches it off by itself when the time is up, so a
  // forgotten CMS tab never leaves it running. NOT retained.
  async emitHybridRawLog(
    userId: string,
    deviceId: string,
    minutes: number,
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/cmd/action`,
      { cmd: 'RAWLOG', minutes, ts: Date.now() },
      false,
    );
  }

  /**
   * JK BMS over Bluetooth (ESP32 env esp32dev_jkble): mac = pair with this
   * BMS ("" = forget and scan again), pause = let go of it for N minutes so
   * the JK phone app can connect. Other builds ignore it.
   */
  async emitHybridBmsBle(
    userId: string,
    deviceId: string,
    body: { mac?: string; pause?: number },
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/cmd/action`,
      { cmd: 'BMSBLE', ...body, ts: Date.now() },
      false,
    );
  }

  /**
   * Hardware test (STM32 >= 5.4.41, ESP32 >= 1.3.14): v = 10..180 Vrms runs
   * it (the ESP32 stops the machine first and runs it again after), v = 0
   * stops it; { cmd: 'HWT' } asks for the last $HWT. NOT retained.
   */
  async emitHybridHwTest(
    userId: string,
    deviceId: string,
    body: { cmd: 'HWTEST'; v: number } | { cmd: 'HWT' },
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/cmd/action`,
      { ...body, ts: Date.now() },
      false,
    );
  }

  async clearHybridFirmwareUpdate(
    userId: string,
    deviceId: string,
  ): Promise<void> {
    await this.publishWithRetain(
      `hybrid/${userId}/${deviceId}/firmware/update`,
      '',
      true,
    );
  }

  // A device was added to / removed from the blacklist. Notify the ESP32 on its
  // per-device topic ({inverter|charger}/{uid}/{deviceId}/blacklist), retained
  // so a device that reconnects later still learns its current status.
  @OnEvent(BLACKLIST_CHANGED_EVENT)
  async handleBlacklistChanged(
    payload: BlacklistChangedPayload,
  ): Promise<void> {
    // Minimal payload: lock=true (blacklisted) / lock=false (unblacklisted).
    await this.publishWithRetain(payload.topic, { lock: payload.lock }, true);
  }

  // Generic publish method
  // A publish while disconnected is dropped (a stale command replayed later
  // could surprise the user); say so in the log instead of failing silently.
  private logDropped(topic: string) {
    const now = Date.now();
    if (now - this.lastDropLogAt > 60000) {
      this.lastDropLogAt = now;
      this.logger.warn(`MQTT not connected: dropped publish to ${topic}`);
    }
  }

  async publish(
    topic: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.client || !this.client.connected) {
      this.logDropped(topic);
      return;
    }
    return new Promise((resolve, reject) => {
      this.client.publish(
        topic,
        JSON.stringify(payload),
        { qos: 1 },
        (error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        },
      );
    });
  }

  // Publish with retain flag for Home Assistant discovery
  async publishWithRetain(
    topic: string,
    payload: unknown,
    retain: boolean = true,
  ): Promise<void> {
    if (!this.client || !this.client.connected) {
      this.logDropped(topic);
      return;
    }

    return new Promise((resolve, reject) => {
      const message =
        typeof payload === 'string' ? payload : JSON.stringify(payload);
      this.client.publish(topic, message, { qos: 1, retain }, (error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
  }

  // Check if MQTT client is connected
  isConnected(): boolean {
    return this.client && this.client.connected;
  }
}
