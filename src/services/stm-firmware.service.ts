import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { OnEvent } from '@nestjs/event-emitter';
import { Model } from 'mongoose';
import * as zlib from 'zlib';
import {
  StmChannel,
  StmFirmware,
  StmFirmwareDocument,
  StmProduct,
} from '../models/stm-firmware.schema';
import {
  InverterDevice,
  InverterDeviceDocument,
} from '../models/inverter-device.schema';
import {
  HybridDevice,
  HybridDeviceDocument,
} from '../models/hybrid-device.schema';

/**
 * Device types whose STM32 is updated through the ESP32. Their device
 * documents carry the same stmFwVersion / stmFwCrc / stmInfoAt / stmOta
 * fields; MQTT topics are {kind}/{uid}/{id}/stm/...
 */
export type StmDeviceKind = 'inverter' | 'hybrid';

/** STM32 $INFO HW of the hybrid board with the UCC21550 gate driver (5.4.20+). */
export const HYBRID_UCC_HW = 'F303CB-LF-UCC';
/**
 * Hybrid board ($INFO HW) -> image family. Two gate drivers (Infineon /
 * UCC21550, 5.4.20) x two battery dividers (2 x 470k / 2 x 1M, 5.4.40-1m).
 */
export const HYBRID_HW_PRODUCT: Record<string, StmProduct> = {
  'F303CB-LF': 'hybrid',
  'F303CB-LF-UCC': 'hybrid-ucc',
  'F303CB-LF-1M': 'hybrid-1m',
  'F303CB-LF-UCC-1M': 'hybrid-ucc-1m',
};
/** Product code in the image tail (byte 6) / app.json product_code. */
const STM_PRODUCT_CODE: Partial<Record<StmProduct, number>> = {
  hybrid: 0x03,
  'hybrid-ucc': 0x04,
  'hybrid-ucc-1m': 0x05,
  'hybrid-1m': 0x06,
};

/**
 * Image family a board takes, chosen strictly by $INFO HW for hybrids. The
 * old "anything but F303CB-LF-UCC -> 0x03" rule is gone (a 1M board given a
 * 0x03 image is refused by its bootloader and would never update). No HW
 * yet: "hybrid" (boards from before HW was reported are all Infineon 470k).
 * An unknown HW: null, no image is offered.
 */
export function stmProductFor(
  kind: StmDeviceKind,
  hw?: string | null,
): StmProduct | null {
  if (kind !== 'hybrid') return kind;
  const h = String(hw ?? '')
    .trim()
    .toUpperCase();
  if (!h) return 'hybrid';
  return HYBRID_HW_PRODUCT[h] ?? null;
}

/** Product byte of the 16-byte image tail (0xFF / no tail -> null). */
export function stmImageTailProduct(bin: Buffer): number | null {
  if (bin.length < 16) return null;
  const t = bin.length - 16;
  const w0 = bin.readUInt32LE(t);
  const w1 = bin.readUInt32LE(t + 4);
  const w2 = bin.readUInt32LE(t + 8);
  if (w0 !== 0x56495447) return null;
  if (bin.readUInt32LE(t + 12) !== ~(w0 + w1 + w2) >>> 0) return null;
  const p = bin[t + 6];
  return p === 0xff ? null : p;
}

/** The STM32 fields of an inverter / hybrid device document. */
export type StmDeviceDoc = Pick<
  InverterDevice,
  | 'userId'
  | 'deviceId'
  | 'firmwareVersion'
  | 'stmFwVersion'
  | 'stmFwCrc'
  | 'stmHw'
  | 'stmInfoAt'
  | 'stmOta'
>;

/** STM32 image with users' release notes (notes of the CMS entry). */
export interface StmRelease {
  version: string;
  notes: string;
  date: string | null;
  installed: boolean;
  isNew: boolean;
}
import { MqttService } from './mqtt.service';
import { SpacesService } from './spaces.service';
import { SpacesCleanupService } from './spaces-cleanup.service';
import { BetaFirmwareDeviceService } from './beta-firmware-device.service';
import { FIRMWARE_BASE_URL, compareFirmwareVersions } from './firmware.service';

// ---------------------------------------------------------------------------
// Versions are "major.voltage.patch":
//   major   = product generation / chip (3 = grid-tie F303, 2 = grid-tie G431)
//   voltage = battery voltage class (1 = 12V, 2 = 24V, 3 = 36V, 4 = 48V...)
// A device only gets images with the SAME major and voltage as the version
// its STM32 reports (telemetry field 13); among those the highest wins.
// ---------------------------------------------------------------------------

/** Only strings / finite numbers are accepted as text from device reports. */
function asText(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

export interface StmVersion {
  version: string; // normalized "a.b.c"
  major: number; // a: product generation / chip (3 = F303, 2 = G431)
  voltageCode: number; // b
}

/** Parse "a.b.c" (optional leading "v"). Null if not exactly 3 numbers. */
export function parseStmVersion(raw: unknown): StmVersion | null {
  const text = asText(raw)?.trim().replace(/^v/i, '');
  if (!text) return null;
  // A build suffix ("5.4.40-1m") is dropped: the board type is the product.
  const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:[-+][0-9a-z.-]+)?$/i.exec(text);
  if (!m) return null;
  const voltageCode = Number(m[2]);
  if (voltageCode < 1) return null;
  return {
    version: `${Number(m[1])}.${voltageCode}.${Number(m[3])}`,
    major: Number(m[1]),
    voltageCode,
  };
}

/** Chip of a version's major number (3 -> "F303", 2 -> "G431"). */
export function chipLabel(major: number | null | undefined): string | null {
  if (major === 3) return 'F303';
  if (major === 2) return 'G431';
  return major ? `gen ${major}` : null;
}

/** 1 -> "12V", 2 -> "24V", 3 -> "36V", 4 -> "48V"... */
export function voltageLabel(code: number | null | undefined): string | null {
  return code ? `${code * 12}V` : null;
}

/**
 * Version in the 16-byte image tail written by the STM32 build
 * ("GTIV", variant, family, product, 0xFF, fw_version 0x00MMmmpp, checksum).
 * Null when the image has no (valid) tail or no version.
 */
export function stmImageTailVersion(bin: Buffer): string | null {
  if (bin.length < 16) return null;
  const t = bin.length - 16;
  const w0 = bin.readUInt32LE(t);
  const w1 = bin.readUInt32LE(t + 4);
  const w2 = bin.readUInt32LE(t + 8);
  const chk = bin.readUInt32LE(t + 12);
  if (w0 !== 0x56495447) return null; // "GTIV"
  if (chk !== ~(w0 + w1 + w2) >>> 0) return null;
  if (w2 === 0xffffffff) return null;
  return `${(w2 >>> 16) & 0xff}.${(w2 >>> 8) & 0xff}.${w2 & 0xff}`;
}

export function normalizeCrc32(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return '0x' + (raw >>> 0).toString(16).toUpperCase().padStart(8, '0');
  }
  const text = asText(raw);
  if (text === null) return null;
  const s = text.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{1,8}$/.test(s)) return null;
  return '0x' + s.toUpperCase().padStart(8, '0');
}

export interface StmTarget {
  id: string;
  product: StmProduct;
  channel: StmChannel;
  version: string;
  major: number;
  chip: string | null;
  voltageCode: number;
  voltage: string | null;
  url: string;
  size: number;
  crc32: string;
  appBase: string | null;
}

export interface DeviceStmInfo {
  /** Image family this board takes (hybrids: by $INFO HW; null = unknown board). */
  product: StmProduct | null;
  /** STM32 $INFO HW, when known. */
  hw: string | null;
  version: string | null;
  major: number | null;
  chip: string | null;
  voltageCode: number | null;
  voltage: string | null;
  crc32: string | null;
  reportedAt: Date | null;
  /** ESP32 firmware supports STM32 FOTA. */
  supported: boolean;
  minEspVersion: string;
  target: StmTarget | null;
  updateAvailable: boolean;
  /** Why no update can be offered (null when target exists). */
  reason: null | 'esp_firmware_too_old' | 'version_unknown' | 'no_firmware';
  lastOta: InverterDevice['stmOta'];
}

const MAX_IMAGE_BYTES = 256 * 1024;
const TRIGGER_COOLDOWN_MS = 120000; // download + ~40 s flash + reboot

/**
 * STM32 firmware (FOTA through the ESP32):
 *  - registry of the static images (CMS),
 *  - what each device runs (reported by the STM32 via the ESP32),
 *  - which image a device should get, and the MQTT trigger.
 *
 * Device contract (ESP32 side, to be implemented):
 *  - report : PATCH /api/stm-firmware/info/:userId/:deviceId
 *             or MQTT inverter/{uid}/{id}/stm/info
 *             { version: "a.b.c", crc32? }
 *  - fetch  : GET /api/stm-firmware?deviceId=&userId=  -> StmTarget
 *  - trigger: MQTT inverter/{uid}/{id}/stm/update (non-retained)
 *             { action: "stm_update", version, crc32, force }
 *  - status : MQTT inverter/{uid}/{id}/stm/ota/status
 *             { status, progress?, message? }
 */
@Injectable()
export class StmFirmwareService {
  private readonly logger = new Logger(StmFirmwareService.name);
  private readonly triggerAt = new Map<string, number>();
  readonly minEspVersion: string;
  readonly minEspVersionHybrid: string;
  /**
   * STM32 images live next to the ESP32 firmware, one folder per version:
   *   {baseUrl}/{product}/{version}/app.bin (+ app.json)
   * e.g. https://giabao-inverter.com/firmware/stm/inverter/3.4.1/app.bin
   * (nginx on the firmware server proxies /firmware/stm/ to DO Spaces).
   */
  readonly baseUrl: string;

  /** Folder in the Spaces bucket behind baseUrl (CMS uploads go there). */
  readonly spacesPrefix: string;

  constructor(
    @InjectModel(StmFirmware.name)
    private readonly stmFirmwareModel: Model<StmFirmwareDocument>,
    @InjectModel(InverterDevice.name)
    private readonly inverterDeviceModel: Model<InverterDeviceDocument>,
    @InjectModel(HybridDevice.name)
    private readonly hybridDeviceModel: Model<HybridDeviceDocument>,
    private readonly mqttService: MqttService,
    private readonly betaFirmwareDeviceService: BetaFirmwareDeviceService,
    private readonly spaces: SpacesService,
    private readonly cleanup: SpacesCleanupService,
    configService: ConfigService,
  ) {
    // First ESP32 firmware that implements STM32 FOTA (set when released).
    this.minEspVersion = configService.get<string>(
      'STM_FOTA_MIN_ESP_VERSION',
      '1.0.15',
    );
    // First hybrid ESP32 firmware with STM32 FOTA (stm_fota.cpp).
    this.minEspVersionHybrid = configService.get<string>(
      'STM_FOTA_MIN_ESP_VERSION_HYBRID',
      '1.1.0',
    );
    this.baseUrl = configService
      .get<string>('STM_FIRMWARE_BASE_URL', `${FIRMWARE_BASE_URL}/stm`)
      .replace(/\/+$/, '');
    // Bucket folder that {baseUrl} serves (nginx /firmware/stm/ -> firmware/stm/).
    this.spacesPrefix = configService
      .get<string>('STM_SPACES_PREFIX', 'firmware/stm')
      .replace(/^\/+|\/+$/g, '');
  }

  /** Conventional location of an image: {baseUrl}/{product}/{version}/app.bin */
  defaultBinUrl(product: StmProduct, version: string): string {
    return `${this.baseUrl}/${product}/${version}/app.bin`;
  }

  // ======================= Registry (CMS) ==================================

  list(product?: StmProduct) {
    return this.stmFirmwareModel
      .find(product ? { product } : {})
      .sort({ createdAt: -1 })
      .lean()
      .exec();
  }

  /**
   * Register a static image already on the firmware server. Downloads app.json
   * + app.bin and verifies size, CRC32 and the vector table, so a broken
   * upload can never be offered.
   */
  async register(dto: {
    product: StmProduct;
    channel: StmChannel;
    version: string;
    binUrl?: string;
    manifestUrl?: string;
    notes?: string;
  }) {
    const parsed = this.requireVersion(dto.version);
    // Default: the conventional path under the firmware server (same scheme
    // as the ESP32 firmware); an explicit URL overrides it.
    const binUrl =
      dto.binUrl?.trim() || this.defaultBinUrl(dto.product, parsed.version);
    const bin = await this.fetchBinary(binUrl);

    // app.json is optional: when present (explicit URL, or next to app.bin)
    // its size/crc32 must match the downloaded file.
    const manifestUrl =
      dto.manifestUrl?.trim() || binUrl.replace(/[^/]+$/, 'app.json');
    const manifest = await this.fetchManifest(
      manifestUrl,
      !!dto.manifestUrl?.trim(),
    );
    const checked = this.checkImage(bin, manifest, parsed, dto.product);
    return this.saveImage(dto, parsed, binUrl, bin.length, checked);
  }

  /**
   * Upload app.bin (+ optional app.json) from the CMS to DO Spaces at the
   * conventional path, then register it. The version comes from the form, or
   * app.json's fw_version, or the image tail. Existing files are never
   * overwritten (the stored CRC would no longer match what devices download).
   */
  async upload(
    dto: {
      product: StmProduct;
      channel: StmChannel;
      version?: string;
      notes?: string;
    },
    bin: Buffer,
    manifestBuf?: Buffer,
  ) {
    this.spaces.assertEnabled();
    if (!bin?.length || bin.length > MAX_IMAGE_BYTES) {
      throw new BadRequestException(
        `app.bin is empty or too large (max ${MAX_IMAGE_BYTES / 1024} KB)`,
      );
    }
    const manifest = manifestBuf ? this.parseManifest(manifestBuf) : null;
    const tailVersion = stmImageTailVersion(bin);
    const rawVersion =
      dto.version?.trim() ||
      (manifest && asText(manifest.fw_version)) ||
      tailVersion;
    if (!rawVersion) {
      throw new BadRequestException(
        'Version is required (not given, and app.json / the image carry none)',
      );
    }
    const parsed = this.requireVersion(rawVersion);
    const checked = this.checkImage(bin, manifest, parsed, dto.product);

    // One file per product + version, whatever the channel.
    const existing = await this.stmFirmwareModel
      .findOne({ product: dto.product, version: parsed.version })
      .lean()
      .exec();
    if (existing) {
      throw new ConflictException(
        `v${parsed.version} (${dto.product}) is already registered - build a new version instead of replacing it`,
      );
    }
    const dir = `${this.spacesPrefix}/${dto.product}/${parsed.version}`;
    if (await this.spaces.exists(`${dir}/app.bin`)) {
      throw new ConflictException(
        `${dir}/app.bin already exists on Spaces - build a new version instead of replacing it`,
      );
    }
    await this.spaces.putPublic(
      `${dir}/app.bin`,
      bin,
      'application/octet-stream',
    );
    if (manifestBuf) {
      await this.spaces.putPublic(
        `${dir}/app.json`,
        manifestBuf,
        'application/json',
      );
    }

    const url = this.defaultBinUrl(dto.product, parsed.version);
    const saved = await this.saveImage(dto, parsed, url, bin.length, checked);
    return { ...saved, warning: await this.checkServed(url, bin.length) };
  }

  /**
   * After an upload: is the file really served at its public URL (nginx ->
   * Spaces)? Returns a warning text instead of failing.
   */
  private async checkServed(url: string, size: number): Promise<string | null> {
    try {
      const buf = await this.fetchBinary(url);
      return buf.length === size
        ? null
        : `Uploaded, but ${url} serves ${buf.length} B instead of ${size} B`;
    } catch (err) {
      return `Uploaded to Spaces, but ${url} is not reachable (${(err as Error).message}) - check the nginx /firmware/stm/ proxy`;
    }
  }

  private requireVersion(raw: string): StmVersion {
    const parsed = parseStmVersion(raw);
    if (!parsed) {
      throw new BadRequestException(
        'Version must be "major.voltage.patch", e.g. 3.4.1 (2nd number: 1 = 12V, 2 = 24V, 3 = 36V, 4 = 48V)',
      );
    }
    return parsed;
  }

  /** Size / CRC32 vs app.json, image tail version, vector table. */
  private checkImage(
    bin: Buffer,
    manifest: Record<string, unknown> | null,
    parsed: StmVersion,
    product?: StmProduct,
  ): { crc: string; appBase: string | null; built: string | null } {
    const crc = normalizeCrc32(zlib.crc32(bin) >>> 0)!;
    if (product) this.checkProduct(bin, manifest, product);
    if (manifest) {
      if (manifest.size !== undefined && Number(manifest.size) !== bin.length) {
        throw new BadRequestException(
          `Size mismatch: app.json says ${Number(manifest.size)} B, app.bin is ${bin.length} B`,
        );
      }
      const expected = normalizeCrc32(manifest.crc32);
      if (expected && expected !== crc) {
        throw new BadRequestException(
          `CRC32 mismatch: app.json ${expected}, app.bin ${crc}`,
        );
      }
      const manifestVersion = parseStmVersion(manifest.fw_version);
      if (manifestVersion && manifestVersion.version !== parsed.version) {
        throw new BadRequestException(
          `Version mismatch: app.json says ${manifestVersion.version}, registering ${parsed.version}`,
        );
      }
    }

    // The version the STM32 build wrote into the image tail must match too
    // (the ESP32 refuses the image otherwise).
    const tail = stmImageTailVersion(bin);
    if (tail && tail !== parsed.version) {
      throw new BadRequestException(
        `Version mismatch: the image itself says ${tail}, registering ${parsed.version}`,
      );
    }

    // Vector table sanity: initial SP in SRAM, reset handler inside the image.
    const appBase =
      manifest && typeof manifest.app_base === 'string'
        ? manifest.app_base
        : null;
    if (bin.length < 8 || bin.readUInt32LE(0) >>> 24 !== 0x20) {
      throw new BadRequestException(
        'app.bin does not look like an STM32 image (bad stack pointer)',
      );
    }
    const base = appBase ? parseInt(appBase, 16) : NaN;
    const reset = bin.readUInt32LE(4) & ~1;
    if (Number.isFinite(base) && (reset < base || reset >= base + bin.length)) {
      throw new BadRequestException(
        'app.bin reset vector is outside the image (wrong app_base?)',
      );
    }
    return {
      crc,
      appBase,
      built:
        manifest && typeof manifest.built === 'string' ? manifest.built : null,
    };
  }

  /**
   * Hybrid boards (5.4.20+): Infineon (0x03, "hybrid") and UCC21550 (0x04,
   * "hybrid-ucc") images can't be swapped. Check the image's own product code
   * (tail byte 6) and app.json against the product it is registered under.
   */
  private checkProduct(
    bin: Buffer,
    manifest: Record<string, unknown> | null,
    product: StmProduct,
  ): void {
    const want = STM_PRODUCT_CODE[product];
    if (want === undefined) return;
    const fail = (what: string) => {
      throw new BadRequestException(
        `Wrong board type: ${what}, registering as "${product}" (product code 0x0${want})`,
      );
    };
    const mProduct = manifest ? asText(manifest.product) : null;
    if (mProduct && mProduct.trim() !== product) {
      fail(`app.json says product "${mProduct.trim()}"`);
    }
    const mCodeRaw = manifest ? manifest.product_code : undefined;
    if (mCodeRaw !== undefined && mCodeRaw !== null && mCodeRaw !== '') {
      const code =
        typeof mCodeRaw === 'number'
          ? mCodeRaw
          : parseInt(asText(mCodeRaw) ?? '', 16);
      if (Number.isFinite(code) && code !== want) {
        fail(
          `app.json says product_code 0x${code.toString(16).padStart(2, '0')}`,
        );
      }
    }
    const tail = stmImageTailProduct(bin);
    if (tail !== null && tail !== want) {
      fail(
        `the image itself is for product 0x${tail.toString(16).padStart(2, '0')}`,
      );
    }
    // A UCC / 1M image must say so: before 5.4.20 the UCC build still
    // carried 0x03, and a 1M board must never get a 470k image.
    if (product !== 'hybrid' && tail === null) {
      fail(
        `the image carries no product code (${product} images need 0x0${want})`,
      );
    }
  }

  private async saveImage(
    dto: { product: StmProduct; channel: StmChannel; notes?: string },
    parsed: StmVersion,
    url: string,
    size: number,
    checked: { crc: string; appBase: string | null; built: string | null },
  ) {
    try {
      const created = await this.stmFirmwareModel.create({
        product: dto.product,
        channel: dto.channel,
        version: parsed.version,
        major: parsed.major,
        voltageCode: parsed.voltageCode,
        url,
        size,
        crc32: checked.crc,
        appBase: checked.appBase,
        built: checked.built,
        notes: dto.notes?.trim() ?? '',
        enabled: true,
      });
      this.logger.log(
        `Registered STM32 ${dto.product}/${dto.channel} v${parsed.version} (${chipLabel(parsed.major)} ${voltageLabel(parsed.voltageCode)}) ${checked.crc}`,
      );
      return created.toObject();
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        throw new ConflictException(
          `v${parsed.version} (${dto.channel}) is already registered`,
        );
      }
      throw err;
    }
  }

  private parseManifest(buf: Buffer): Record<string, unknown> {
    try {
      // PowerShell writes a UTF-8 BOM.
      const obj: unknown = JSON.parse(
        buf.toString('utf8').replace(/^\uFEFF/, ''),
      );
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        return obj as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
    throw new BadRequestException('app.json is not a valid JSON object');
  }

  /** Enable/disable an image and/or move it to another channel. */
  async update(
    id: string,
    changes: { enabled?: boolean; channel?: StmChannel },
  ) {
    const $set: { enabled?: boolean; channel?: StmChannel } = {};
    if (typeof changes.enabled === 'boolean') $set.enabled = changes.enabled;
    if (changes.channel) $set.channel = changes.channel;
    if (Object.keys($set).length === 0) {
      throw new BadRequestException('Nothing to change (enabled / channel)');
    }
    try {
      const fw = await this.stmFirmwareModel
        .findByIdAndUpdate(id, { $set }, { new: true })
        .lean()
        .exec();
      if (!fw) throw new NotFoundException('STM32 firmware not found');
      this.logger.log(
        `STM32 ${fw.product} v${fw.version}: channel=${fw.channel} enabled=${fw.enabled}`,
      );
      return fw;
    } catch (err) {
      if ((err as { code?: number }).code === 11000) {
        throw new ConflictException(
          `This version is already registered on the ${changes.channel} channel`,
        );
      }
      throw err;
    }
  }

  async remove(id: string) {
    const fw = await this.stmFirmwareModel.findByIdAndDelete(id).lean().exec();
    if (!fw) throw new NotFoundException('STM32 firmware not found');
    // Files uploaded by this server (conventional URL) go too, right away.
    const ours = fw.url === this.defaultBinUrl(fw.product, fw.version);
    const dir = `${this.spacesPrefix}/${fw.product}/${fw.version}`;
    const files = ours
      ? await this.cleanup.deleteNow('stm', fw.product, fw.version, [
          `${dir}/app.bin`,
          `${dir}/app.json`,
        ])
      : 'none';
    return {
      message:
        files === 'deleted'
          ? 'Deleted - files removed from Spaces'
          : files === 'queued'
            ? 'Deleted - Spaces did not answer, the files will be removed in a few minutes'
            : 'Deleted',
    };
  }

  /** app.json, or null when it is optional (default URL) and missing. */
  private async fetchManifest(
    url: string,
    required: boolean,
  ): Promise<Record<string, unknown> | null> {
    let text: string;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) {
        if (!required && (res.status === 404 || res.status === 403)) {
          return null;
        }
        throw new Error(`HTTP ${res.status}`);
      }
      text = await res.text();
    } catch (err) {
      throw new BadRequestException(
        `Cannot download app.json (${url}): ${(err as Error).message}`,
      );
    }
    try {
      // PowerShell writes a UTF-8 BOM.
      return JSON.parse(text.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    } catch {
      throw new BadRequestException(`app.json is not valid JSON (${url})`);
    }
  }

  private async fetchBinary(url: string): Promise<Buffer> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_IMAGE_BYTES) {
        throw new Error(`unexpected size ${buf.length} B`);
      }
      return buf;
    } catch (err) {
      throw new BadRequestException(
        `Cannot download app.bin (${url}): ${(err as Error).message}`,
      );
    }
  }

  // ======================= Targets ==========================================

  private toTarget(fw: StmFirmware): StmTarget {
    return {
      id: String(fw._id),
      product: fw.product,
      channel: fw.channel,
      version: fw.version,
      major: fw.major,
      chip: chipLabel(fw.major),
      voltageCode: fw.voltageCode,
      voltage: voltageLabel(fw.voltageCode),
      url: fw.url,
      size: fw.size,
      crc32: fw.crc32,
      appBase: fw.appBase ?? null,
    };
  }

  /**
   * Image a board should run: the highest enabled stable version with the
   * same major (chip) and voltage class; devices on the beta list may also
   * get a (higher) beta.
   */
  async findTarget(
    product: StmProduct,
    major: number,
    voltageCode: number,
    beta: boolean,
  ): Promise<StmTarget | null> {
    const channels: StmChannel[] = beta ? ['stable', 'beta'] : ['stable'];
    const list = await this.stmFirmwareModel
      .find({
        product,
        major,
        voltageCode,
        enabled: true,
        channel: { $in: channels },
      })
      .lean()
      .exec();
    if (list.length === 0) return null;
    list.sort((a, b) => compareFirmwareVersions(b.version, a.version));
    return this.toTarget(list[0]);
  }

  private minEspFor(kind: StmDeviceKind): string {
    return kind === 'hybrid' ? this.minEspVersionHybrid : this.minEspVersion;
  }

  /** Device collection of a kind (same STM32 fields in both). */
  private devModel(kind: StmDeviceKind): Model<InverterDeviceDocument> {
    return kind === 'hybrid'
      ? (this.hybridDeviceModel as unknown as Model<InverterDeviceDocument>)
      : this.inverterDeviceModel;
  }

  espSupportsStmFota(
    espVersion?: string | null,
    kind: StmDeviceKind = 'inverter',
  ): boolean {
    if (!espVersion) return false;
    return compareFirmwareVersions(espVersion, this.minEspFor(kind)) >= 0;
  }

  /** Device already runs the target image (or newer)? */
  isUpToDate(device: StmDeviceDoc, target: StmTarget): boolean {
    if (device.stmFwCrc && normalizeCrc32(device.stmFwCrc) === target.crc32) {
      return true;
    }
    const current = parseStmVersion(device.stmFwVersion);
    return (
      !!current && compareFirmwareVersions(current.version, target.version) >= 0
    );
  }

  async describe(
    device: StmDeviceDoc,
    kind: StmDeviceKind = 'inverter',
  ): Promise<DeviceStmInfo> {
    const supported = this.espSupportsStmFota(device.firmwareVersion, kind);
    const current = parseStmVersion(device.stmFwVersion);
    let target: StmTarget | null = null;
    let reason: DeviceStmInfo['reason'] = null;
    if (!supported) {
      reason = 'esp_firmware_too_old';
    } else if (!current) {
      reason = 'version_unknown';
    } else {
      const fam = stmProductFor(kind, device.stmHw);
      target = fam
        ? await this.findTarget(
            fam,
            current.major,
            current.voltageCode,
            this.betaFirmwareDeviceService.isBeta(
              device.deviceId,
              device.userId,
            ),
          )
        : null;
      if (!target) reason = 'no_firmware';
    }
    return {
      product: stmProductFor(kind, device.stmHw),
      hw: device.stmHw ?? null,
      version: current?.version ?? device.stmFwVersion ?? null,
      major: current?.major ?? null,
      chip: chipLabel(current?.major),
      voltageCode: current?.voltageCode ?? null,
      voltage: voltageLabel(current?.voltageCode),
      crc32: device.stmFwCrc ?? null,
      reportedAt: device.stmInfoAt ?? null,
      supported,
      minEspVersion: this.minEspFor(kind),
      target,
      updateAvailable: !!target && !this.isUpToDate(device, target),
      reason,
      lastOta: device.stmOta ?? null,
    };
  }

  /**
   * Release notes of the STM32 images this device could run (same product,
   * chip and voltage class, enabled, up to its target), newest first.
   */
  async releases(
    kind: StmDeviceKind,
    info: DeviceStmInfo,
    beta: boolean,
    limit = 10,
  ): Promise<StmRelease[]> {
    if (info.major === null || info.voltageCode === null || !info.product) {
      return [];
    }
    const channels: StmChannel[] = beta ? ['stable', 'beta'] : ['stable'];
    const docs = await this.stmFirmwareModel
      .find({
        product: info.product,
        major: info.major,
        voltageCode: info.voltageCode,
        enabled: true,
        channel: { $in: channels },
      })
      .lean()
      .exec();
    const upTo = info.target?.version ?? info.version;
    return docs
      .filter((d) => !upTo || compareFirmwareVersions(d.version, upTo) <= 0)
      .sort((a, b) => compareFirmwareVersions(b.version, a.version))
      .slice(0, limit)
      .map((d) => ({
        version: d.version,
        notes: (d.notes ?? '').trim(),
        date: d.createdAt ? new Date(d.createdAt).toISOString() : null,
        installed: d.version === info.version,
        isNew:
          !!info.version &&
          compareFirmwareVersions(d.version, info.version) > 0,
      }));
  }

  private async findDevice(
    userId: string,
    deviceId: string,
    kind: StmDeviceKind = 'inverter',
  ): Promise<StmDeviceDoc> {
    const device = (await this.devModel(kind)
      .findOne({ userId, deviceId })
      .lean()
      .exec()) as StmDeviceDoc | null;
    if (!device) throw new NotFoundException(`Device ${deviceId} not found`);
    return device;
  }

  async describeByUserDevice(
    userId: string,
    deviceId: string,
    kind: StmDeviceKind = 'inverter',
  ) {
    return this.describe(await this.findDevice(userId, deviceId, kind), kind);
  }

  async describeById(id: string, kind: StmDeviceKind = 'inverter') {
    const device = (await this.devModel(kind)
      .findById(id)
      .lean()
      .exec()) as StmDeviceDoc | null;
    if (!device) throw new NotFoundException(`Device with ID ${id} not found`);
    return {
      userId: device.userId,
      deviceId: device.deviceId,
      ...(await this.describe(device, kind)),
    };
  }

  /** ESP32: image to download for this device (404 when none). */
  async targetForEsp(
    userId: string,
    deviceId: string,
    kind: StmDeviceKind = 'inverter',
  ): Promise<StmTarget> {
    const info = await this.describeByUserDevice(userId, deviceId, kind);
    if (!info.target) {
      throw new NotFoundException(
        `No STM32 firmware for this device (${info.reason ?? 'unknown'})`,
      );
    }
    return info.target;
  }

  // ======================= Device reports ===================================

  async reportInfo(
    userId: string,
    deviceId: string,
    info: { version?: unknown; crc32?: unknown },
    kind: StmDeviceKind = 'inverter',
  ) {
    const parsed = parseStmVersion(info.version);
    if (!parsed) {
      throw new BadRequestException(
        'version is required as "major.voltage.patch", e.g. 1.2.0',
      );
    }
    const crc = normalizeCrc32(info.crc32);
    const model = this.devModel(kind);

    // No CRC in the report (e.g. a hybrid $INFO): keep the stored one while
    // the version is unchanged, forget it when the version changed.
    if (!crc) {
      await model
        .updateOne(
          { userId, deviceId, stmFwVersion: { $ne: parsed.version } },
          { $set: { stmFwCrc: null } },
        )
        .exec();
    }
    const device = await model
      .findOneAndUpdate(
        { userId, deviceId },
        {
          $set: {
            stmFwVersion: parsed.version,
            ...(crc ? { stmFwCrc: crc } : {}),
            stmInfoAt: new Date(),
          },
        },
        { new: true },
      )
      .lean()
      .exec();
    if (!device) throw new NotFoundException(`Device ${deviceId} not found`);
    return {
      version: parsed.version,
      voltage: voltageLabel(parsed.voltageCode),
      crc32: crc,
    };
  }

  @OnEvent('stm.info.received')
  async onInfoMessage(payload: {
    userId: string;
    deviceId: string;
    data: Record<string, unknown>;
  }) {
    try {
      await this.reportInfo(payload.userId, payload.deviceId, payload.data);
    } catch {
      // Bad/unknown report: ignore (the HTTP path reports errors).
    }
  }

  /** Hybrid: the STM32 version comes with each $INFO frame (FW=a.b.c). */
  @OnEvent('hybrid.data.received')
  async onHybridFrame(payload: {
    userId: string;
    deviceId: string;
    data: Record<string, unknown>;
  }) {
    const d = payload.data ?? {};
    if (typeof d.type !== 'string' || d.type.toUpperCase() !== 'INFO') return;
    // Board type (5.4.20+: Infineon "F303CB-LF" / UCC21550 "F303CB-LF-UCC"):
    // decides which image family the device is offered.
    const hw = typeof d.HW === 'string' ? d.HW.trim().slice(0, 32) : '';
    if (hw) {
      await this.hybridDeviceModel
        .updateOne(
          {
            userId: payload.userId,
            deviceId: payload.deviceId,
            stmHw: { $ne: hw },
          },
          { $set: { stmHw: hw } },
        )
        .exec()
        .catch(() => undefined);
    }
    if (!d.FW) return;
    try {
      await this.reportInfo(
        payload.userId,
        payload.deviceId,
        { version: d.FW },
        'hybrid',
      );
    } catch {
      // Not "a.b.c" / unknown device: ignore.
    }
  }

  @OnEvent('stm.ota.status.received')
  async onOtaStatus(payload: {
    userId: string;
    deviceId: string;
    status?: string;
    progress?: number;
    message?: string;
    kind?: StmDeviceKind;
  }) {
    if (!payload.status) return;
    await this.devModel(payload.kind ?? 'inverter')
      .updateOne(
        { userId: payload.userId, deviceId: payload.deviceId },
        {
          $set: {
            'stmOta.status': payload.status,
            'stmOta.progress':
              typeof payload.progress === 'number' ? payload.progress : null,
            'stmOta.message':
              typeof payload.message === 'string'
                ? payload.message.slice(0, 200)
                : null,
            'stmOta.at': new Date(),
          },
        },
      )
      .exec()
      .catch(() => undefined);
  }

  // ======================= Trigger ==========================================

  /**
   * Validate and publish the STM32 update trigger. Used by the CMS (single +
   * bulk), the web and the mobile app.
   */
  async trigger(
    userId: string,
    deviceId: string,
    opts: {
      force?: boolean;
      source: 'cms' | 'web' | 'app' | 'bulk';
      skipCooldown?: boolean;
      kind?: StmDeviceKind;
    },
  ): Promise<{ success: true; targetVersion: string; crc32: string }> {
    const kind = opts.kind ?? 'inverter';
    const device = await this.findDevice(userId, deviceId, kind);
    const info = await this.describe(device, kind);
    if (!info.target) {
      const msg: Record<string, string> = {
        esp_firmware_too_old: `ESP32 firmware ${device.firmwareVersion ?? '?'} không hỗ trợ cập nhật STM32 (cần >= ${this.minEspFor(kind)})`,
        version_unknown:
          'Chưa biết phiên bản STM32 của thiết bị (STM32 chưa báo phiên bản)',
        no_firmware: `Chưa có firmware STM32 cho ${info.chip ?? '?'} ${info.voltage ?? '?'}`,
      };
      throw new BadRequestException(
        msg[info.reason ?? ''] ?? 'Không có firmware STM32 phù hợp',
      );
    }
    if (!info.updateAvailable && !opts.force) {
      throw new BadRequestException(
        `STM32 đã ở phiên bản mới nhất (${info.version ?? info.crc32 ?? info.target.version})`,
      );
    }
    if (!this.mqttService.isConnected()) {
      throw new HttpException(
        'Máy chủ MQTT đang mất kết nối, vui lòng thử lại sau',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const key = `${userId}/${deviceId}`;
    const now = Date.now();
    if (!opts.skipCooldown) {
      const last = this.triggerAt.get(key) ?? 0;
      if (now - last < TRIGGER_COOLDOWN_MS) {
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            message:
              'Đã gửi lệnh cập nhật STM32, vui lòng chờ thiết bị cập nhật xong',
            retryAfterSeconds: Math.ceil(
              (TRIGGER_COOLDOWN_MS - (now - last)) / 1000,
            ),
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }
    if (this.triggerAt.size > 2000) this.triggerAt.clear();
    this.triggerAt.set(key, now);

    await this.publishTrigger(
      userId,
      deviceId,
      info.target,
      !!opts.force,
      kind,
    );
    await this.devModel(kind)
      .updateOne(
        { userId, deviceId },
        {
          $set: {
            stmOta: {
              status: 'sent',
              progress: null,
              message: null,
              targetVersion: info.target.version,
              source: opts.source,
              at: new Date(),
            },
          },
        },
      )
      .exec();
    return {
      success: true,
      targetVersion: info.target.version,
      crc32: info.target.crc32,
    };
  }

  /** Small, non-retained trigger (PubSubClient buffer on the ESP32 is 256 B). */
  publishTrigger(
    userId: string,
    deviceId: string,
    target: StmTarget,
    force: boolean,
    kind: StmDeviceKind = 'inverter',
  ): Promise<void> {
    return this.mqttService.publish(
      `${kind}/${userId}/${deviceId}/stm/update`,
      {
        action: 'stm_update',
        version: target.version,
        crc32: target.crc32,
        force,
        ts: Date.now(),
      },
    );
  }
}
