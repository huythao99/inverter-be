// HINVLF v1 (STM32 hybrid low-frequency inverter) — see esp32-hybrid
// PROTOCOL_HINVLF_V1.md. Pure helpers (no Nest), unit-tested in hybrid.spec.ts.

export const HYBRID_MODES = [
  'OFF',
  'OFFGRID',
  'LOAD',
  'CHG',
  'EXPORT',
  // STM32 firmware >= 5.4.5: charge the battery from the surplus another
  // grid-tie PV inverter pushes out (CT sees export); no discharge.
  'ACCOUPLE',
  // >= 5.4.10: LOAD + ACCOUPLE (follow the load, charge from the surplus).
  'LOADACC',
  // >= 5.4.43: LOAD, but below VEXP it charges from the grid (max 500 W) to
  // hold the battery at VEXP instead of resting.
  'LOADHOLD',
] as const;
export type HybridMode = (typeof HYBRID_MODES)[number];

/** Writable keys ($SET), in the order they are sent. */
export const HYBRID_CONFIG_KEYS = [
  'MODE',
  'PCHG',
  'PEXP',
  'PIMP',
  'VEXP',
  'VCUT',
  'VRES',
  'PMAX',
  'PCMAX',
  // STM32 >= 5.4.43 only (present in $CFG): off-grid power limit; PMAX is then
  // the grid-tied limit only. Older machines answer NAK KEY.
  'PMAXOG',
] as const;
export type HybridConfigKey = (typeof HYBRID_CONFIG_KEYS)[number];

/** Read-only $CFG keys (shown, never sent). */
export const HYBRID_READONLY_KEYS = [
  'VCV',
  'VOVP',
  'SYS',
  'FHZ',
  'VGMAX',
  'VGMIN',
  'VBMAX',
  'SRC',
] as const;

/**
 * Commands the app may send (cmd/action). SAVE: "Lưu" after an advanced
 * change (§13; a normal change is saved by the ESP32 itself). FWU: never.
 */
export const HYBRID_COMMANDS = [
  'FAULT_RST',
  'STOP',
  'RUN',
  'SAVE',
  // STM32 >= 5.4.23: measure the transformer leakage inductance (result in
  // $ADV LFST / LFID). The app warns the user (AC input off, no load) first.
  'LFMEAS',
  // STM32 >= 5.4.29: wake a machine held off by the LCD power button. The
  // ESP32 (>= 1.3.9) re-sends $SET,MODE=<current mode>; $CMD,RUN doesn't.
  'POWERON',
] as const;
export type HybridCommand = (typeof HYBRID_COMMANDS)[number];

export type HybridConfig = Partial<{
  MODE: HybridMode;
  PCHG: number;
  PEXP: number;
  PIMP: number;
  VEXP: number;
  VCUT: number;
  VRES: number;
  PMAX: number;
  PCMAX: number;
  PMAXOG: number;
}>;

const POWER_KEYS = ['PCHG', 'PEXP', 'PIMP', 'PMAX', 'PCMAX', 'PMAXOG'] as const;
const VOLT_KEYS = ['VEXP', 'VCUT', 'VRES'] as const;

export interface HybridConfigError {
  key: string;
  message: string;
}

/** Number from a $CFG value / API input, undefined if not a plain number. */
export function num(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string' || !/^[-+]?\d+(\.\d+)?$/.test(v.trim())) {
    return undefined;
  }
  return Number(v);
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * Parse an API patch: only known keys, MODE upper-cased, powers rounded to
 * whole W, voltages to 0.1 V. Unknown / malformed values -> errors.
 */
export function parseHybridPatch(input: Record<string, unknown>): {
  patch: HybridConfig;
  errors: HybridConfigError[];
} {
  const patch: HybridConfig = {};
  const errors: HybridConfigError[] = [];
  for (const [k, v] of Object.entries(input ?? {})) {
    const key = k.toUpperCase();
    if (!(HYBRID_CONFIG_KEYS as readonly string[]).includes(key)) {
      errors.push({ key: k, message: 'Không hỗ trợ tham số này' });
      continue;
    }
    if (key === 'MODE') {
      const m = typeof v === 'string' ? v.toUpperCase() : '';
      if ((HYBRID_MODES as readonly string[]).includes(m)) {
        patch.MODE = m as HybridMode;
      } else errors.push({ key, message: 'Chế độ không hợp lệ' });
      continue;
    }
    const n = num(v);
    if (n === undefined) {
      errors.push({ key, message: 'Giá trị phải là số' });
      continue;
    }
    (patch as Record<string, number>)[key] = (
      POWER_KEYS as readonly string[]
    ).includes(key)
      ? Math.round(n)
      : round1(n);
  }
  return { patch, errors };
}

/** Machine limits taken from the latest $CFG (undefined = unknown). */
export interface HybridLimits {
  VCV?: number;
  VBMAX?: number;
  /** STM32 firmware ($INFO FW): decides the lower bound of VEXP. */
  fw?: string | null;
  /** $ADV SYS (battery system voltage): caps PMAX / PCMAX (STM32 5.4.37). */
  sys?: number;
}

/**
 * STM32 5.4.37: PMAX / PCMAX cap = 6000 × min(SYS/48, 1) (SYS 12 → 1500,
 * 24 → 3000, 36 → 4500, 48/60 → 6000). Unknown SYS: 6000 (the machine
 * answers NAK RANGE above its real cap).
 */
export function hybridPowerCap(sys?: number | null): number {
  if (sys === undefined || sys === null || !Number.isFinite(sys) || sys <= 0) {
    return 6000;
  }
  return Math.round(6000 * Math.min(sys / 48, 1));
}

/** STM32 version `fw` >= `min` ("5.4.x"); null when `fw` is unknown. */
export function stmFwAtLeast(
  fw: string | null | undefined,
  min: string,
): boolean | null {
  const parse = (x: string) =>
    /^(\d+)\.(\d+)\.(\d+)/.exec(x.trim())?.slice(1, 4).map(Number);
  const v = parse(String(fw ?? ''));
  const m = parse(min);
  if (!v || !m) return null;
  for (let i = 0; i < 3; i++) if (v[i] !== m[i]) return v[i] > m[i];
  return true;
}

/** First STM32 firmware with MODE=LOADHOLD and PMAXOG. */
export const HYBRID_LOADHOLD_MIN_FW = '5.4.43';

/**
 * Keys / modes of the patch this machine does not have: PMAXOG unless its
 * $CFG carries it, LOADHOLD on a firmware known to be older than 5.4.43.
 */
export function hybridUnsupported(
  patch: HybridConfig,
  cfg: Record<string, string> | null | undefined,
  fw?: string | null,
): HybridConfigError[] {
  const e: HybridConfigError[] = [];
  const need = `Cần firmware máy từ ${HYBRID_LOADHOLD_MIN_FW}`;
  if (patch.PMAXOG !== undefined && cfg?.PMAXOG === undefined) {
    e.push({ key: 'PMAXOG', message: need });
  }
  if (
    patch.MODE === 'LOADHOLD' &&
    stmFwAtLeast(fw, HYBRID_LOADHOLD_MIN_FW) === false
  ) {
    e.push({ key: 'MODE', message: `${need} (đang ${fw})` });
  }
  return e;
}

/**
 * Lower bound of VEXP: VCUT from STM32 5.4.19 (raising VRES no longer pulls
 * VEXP), VRES before. Unknown firmware: the current rule (VCUT); an older
 * machine answers NAK RANGE, which the app shows.
 */
export function hybridVexpFloorKey(fw?: string | null): 'VCUT' | 'VRES' {
  return stmFwAtLeast(fw, '5.4.19') === false ? 'VRES' : 'VCUT';
}

/**
 * Merge a patch onto the effective config (stored server config over the
 * machine's $CFG), apply the STM32 pull-along rules for keys NOT in the
 * patch, then validate everything. Returns the keys to store (patch keys +
 * pulled-along keys) and the full merged view.
 */
export function mergeHybridConfig(
  base: HybridConfig,
  patch: HybridConfig,
  limits: HybridLimits,
): {
  changes: HybridConfig;
  merged: HybridConfig;
  errors: HybridConfigError[];
} {
  const merged: HybridConfig = { ...base, ...patch };
  const changes: HybridConfig = { ...patch };
  const has = (k: HybridConfigKey) => k in patch;

  // Pull-along (PROTOCOL_HINVLF_V1.md §3 rule 4).
  if (
    !has('PEXP') &&
    merged.PMAX !== undefined &&
    merged.PEXP !== undefined &&
    merged.PEXP > merged.PMAX
  ) {
    merged.PEXP = changes.PEXP = merged.PMAX;
  }
  if (
    !has('PCHG') &&
    merged.PCMAX !== undefined &&
    merged.PCHG !== undefined &&
    merged.PCHG > merged.PCMAX
  ) {
    merged.PCHG = changes.PCHG = merged.PCMAX;
  }
  const floorKey = hybridVexpFloorKey(limits.fw);
  const floor = merged[floorKey];
  if (
    !has('VEXP') &&
    floor !== undefined &&
    merged.VEXP !== undefined &&
    merged.VEXP < floor
  ) {
    merged.VEXP = changes.VEXP = floor;
  }

  return { changes, merged, errors: validateHybridConfig(merged, limits) };
}

/** Ranges + cross constraints (PROTOCOL_HINVLF_V1.md §3). */
export function validateHybridConfig(
  c: HybridConfig,
  limits: HybridLimits,
): HybridConfigError[] {
  const e: HybridConfigError[] = [];
  const range = (k: HybridConfigKey, lo: number, hi: number, msg: string) => {
    const v = c[k] as number | undefined;
    if (v !== undefined && (v < lo || v > hi)) e.push({ key: k, message: msg });
  };
  const cap = hybridPowerCap(limits.sys);
  const sysNote = limits.sys ? ` (pin ${limits.sys} V)` : '';
  range('PMAX', 500, cap, `Công suất tối đa 500 – ${cap} W${sysNote}`);
  range(
    'PMAXOG',
    500,
    cap,
    `Công suất tối đa khi chạy độc lập 500 – ${cap} W${sysNote}`,
  );
  range('PCMAX', 100, cap, `Công suất sạc tối đa 100 – ${cap} W${sysNote}`);
  range('PIMP', -500, 500, 'Công suất nhận lưới -500 – 500 W');
  range('PCHG', 0, c.PCMAX ?? cap, `Công suất sạc 0 – ${c.PCMAX ?? cap} W`);
  range('PEXP', 0, c.PMAX ?? cap, `Công suất đẩy lưới 0 – ${c.PMAX ?? cap} W`);

  const vbmax = limits.VBMAX;
  const vcv = limits.VCV;
  if (c.VCUT !== undefined) {
    if (c.VCUT < 5 || (vbmax !== undefined && c.VCUT > vbmax)) {
      e.push({ key: 'VCUT', message: `Áp ngắt xả 5.0 – ${vbmax ?? '?'} V` });
    } else if (c.VRES !== undefined && c.VCUT > round1(c.VRES - 0.5)) {
      e.push({
        key: 'VCUT',
        message: 'Áp ngắt xả phải thấp hơn áp chạy lại ít nhất 0.5 V',
      });
    }
  }
  if (c.VRES !== undefined) {
    if (c.VCUT !== undefined && c.VRES <= c.VCUT) {
      e.push({ key: 'VRES', message: 'Áp chạy lại phải lớn hơn áp ngắt xả' });
    } else if (vcv !== undefined && c.VRES > round1(vcv - 0.5)) {
      e.push({
        key: 'VRES',
        message: `Áp chạy lại tối đa ${round1(vcv - 0.5)} V (áp sạc − 0.5)`,
      });
    } else if (vbmax !== undefined && c.VRES > vbmax) {
      e.push({ key: 'VRES', message: `Áp chạy lại tối đa ${vbmax} V` });
    }
  }
  if (c.VEXP !== undefined) {
    const lo = c[hybridVexpFloorKey(limits.fw)];
    if (
      (lo !== undefined && c.VEXP < lo) ||
      (vcv !== undefined && c.VEXP > vcv)
    ) {
      e.push({
        key: 'VEXP',
        message: `Mức giữ áp pin ${lo ?? '?'} – ${vcv ?? '?'} V`,
      });
    }
  }
  return e;
}

/** Stored config -> SET item list for the firmware ("MODE=EXPORT,PEXP=1500,VCUT=42.0"). */
export function hybridSetBody(c: HybridConfig | null | undefined): string {
  if (!c) return '';
  const items: string[] = [];
  for (const k of HYBRID_CONFIG_KEYS) {
    const v = c[k];
    if (v === undefined || v === null) continue;
    if (k === 'MODE') items.push(`MODE=${String(v)}`);
    else if ((VOLT_KEYS as readonly string[]).includes(k)) {
      items.push(`${k}=${(v as number).toFixed(1)}`);
    } else items.push(`${k}=${Math.round(v as number)}`);
  }
  return items.join(',');
}

/** $CFG map -> HybridConfig (writable keys only). */
export function hybridConfigFromCfg(
  cfg: Record<string, string> | null | undefined,
): HybridConfig {
  const out: HybridConfig = {};
  if (!cfg) return out;
  const parsed = parseHybridPatch(
    Object.fromEntries(
      HYBRID_CONFIG_KEYS.filter((k) => cfg[k] !== undefined).map((k) => [
        k,
        cfg[k],
      ]),
    ),
  );
  return parsed.patch;
}

/** Keys whose stored value differs from the machine's $CFG ("chờ áp dụng"). */
export function hybridPendingKeys(
  config: HybridConfig | null | undefined,
  cfg: Record<string, string> | null | undefined,
): string[] {
  if (!config || !cfg) return [];
  const pending: string[] = [];
  for (const k of HYBRID_CONFIG_KEYS) {
    const want = config[k];
    if (want === undefined) continue;
    const have = cfg[k];
    if (k === 'MODE') {
      if (String(want) !== have) pending.push(k);
      continue;
    }
    const h = num(have);
    if (h === undefined || Math.abs((want as number) - h) >= 0.005)
      pending.push(k);
  }
  return pending;
}

// ---- Energy (EDIS / ECHG / EIMP / EEXP, Wh, wrap at 1e7, reset on STM boot) ----

export const HYBRID_ENERGY_KEYS = ['EDIS', 'ECHG', 'EIMP', 'EEXP'] as const;
export type HybridEnergyKey = (typeof HYBRID_ENERGY_KEYS)[number];
const ENERGY_WRAP = 10_000_000;

export interface HybridEnergyRef {
  UP: number;
  EDIS: number;
  ECHG: number;
  EIMP: number;
  EEXP: number;
}

/** Counters of a $TLM (null if any is missing / not a number). */
export function hybridEnergyRef(
  tlm: Record<string, string>,
): HybridEnergyRef | null {
  const up = num(tlm.UP);
  if (up === undefined) return null;
  const ref = { UP: up } as HybridEnergyRef;
  for (const k of HYBRID_ENERGY_KEYS) {
    const v = num(tlm[k]);
    if (v === undefined || v < 0) return null;
    ref[k] = v;
  }
  return ref;
}

/**
 * Energy between two $TLM: STM32 rebooted (counters restarted at 0) -> the
 * new value; else (new - old + 1e7) % 1e7. With `elapsedSec` (wall time
 * between the two frames) a reboot that happened while we saw nothing is
 * also detected: without one, UP grows by ~elapsedSec.
 */
export function hybridEnergyDelta(
  prev: HybridEnergyRef,
  next: HybridEnergyRef,
  elapsedSec?: number,
): Record<HybridEnergyKey, number> {
  const rebooted =
    next.UP < prev.UP ||
    (elapsedSec !== undefined && next.UP < prev.UP + elapsedSec - 120);
  const out = {} as Record<HybridEnergyKey, number>;
  for (const k of HYBRID_ENERGY_KEYS) {
    out[k] = rebooted
      ? next[k]
      : (next[k] - prev[k] + ENERGY_WRAP) % ENERGY_WRAP;
  }
  return out;
}

// ---- $ETOT (protocol v1.1): lifetime totals kept in the STM32 flash ----
// Unsigned 32-bit Wh since the factory, never reset (odometer). The STM32
// sends it on $GET,ETOT and every 60 s. A power cut may lose up to 1 h of
// counting, so a total can come back SMALLER than one already seen: keep the
// largest per key and count nothing for the step back.

export type HybridEtot = Record<HybridEnergyKey, number>;
const U32_MAX = 4_294_967_295;

/** Items of a $ETOT (null unless all four are plain unsigned integers). */
export function hybridEtot(items: Record<string, string>): HybridEtot | null {
  const out = {} as HybridEtot;
  for (const k of HYBRID_ENERGY_KEYS) {
    const s = items[k];
    if (typeof s !== 'string' || !/^\d{1,10}$/.test(s)) return null;
    const v = Number(s);
    if (v > U32_MAX) return null;
    out[k] = v;
  }
  return out;
}

/**
 * A $ETOT more than this (Wh) below the largest total seen, or under half of
 * it, is not the up-to-1-hour loss of a power cut but a counter that
 * restarted (STM32 flash cleared, board swapped, ...). Waiting for it to
 * climb back past the old maximum would drop all that energy from the
 * statistics for days (HybridControl0033: EDIS 44921 -> 27803).
 */
export const HYBRID_ETOT_RESET_WH = 1000;

function etotRestarted(max: number, next: number): boolean {
  return next < max - HYBRID_ETOT_RESET_WH || next < max / 2;
}

/**
 * Energy between the largest totals seen so far (`max`) and a new $ETOT:
 * only increases count. A small step back (power cut) counts nothing and
 * keeps the old maximum; a bigger one (see HYBRID_ETOT_RESET_WH) is a counter
 * reset: nothing counted, the new total becomes the reference.
 * Per key. Returns the energy and the new reference totals.
 */
export function hybridEtotDelta(
  max: HybridEtot,
  next: HybridEtot,
): { delta: HybridEtot; max: HybridEtot } {
  const delta = {} as HybridEtot;
  const m = {} as HybridEtot;
  for (const k of HYBRID_ENERGY_KEYS) {
    if (etotRestarted(max[k], next[k])) {
      delta[k] = 0;
      m[k] = next[k];
      continue;
    }
    delta[k] = Math.max(0, next[k] - max[k]);
    m[k] = Math.max(max[k], next[k]);
  }
  return { delta, max: m };
}

/** Calendar day in Vietnam (UTC+7), "YYYY-MM-DD". */
export function vnDay(at: Date = new Date()): string {
  return new Date(at.getTime() + 7 * 3600_000).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// Advanced settings menu ($GET,ADV / $SETADV, STM32 >= 5.4.12, §13)
// ---------------------------------------------------------------------------

/** Writable $SETADV keys: label, unit, value kind. */
export const HYBRID_ADV_KEYS: Record<
  string,
  {
    label: string;
    unit: string;
    kind: 'enum' | 'num';
    values?: string[];
    decimals?: number;
    /** Calibration: applied while running (no RUNNING check on the STM32). */
    cal?: boolean;
  }
> = {
  SYS: {
    label: 'Hệ pin',
    unit: 'V',
    kind: 'enum',
    values: ['12', '24', '36', '48', '60', '72'],
  },
  FHZ: { label: 'Tần số', unit: 'Hz', kind: 'enum', values: ['50', '60'] },
  N: { label: 'Tỉ số biến áp', unit: '', kind: 'num', decimals: 2 },
  CF: { label: 'Tụ lọc Cf', unit: 'µF', kind: 'num', decimals: 1 },
  LF: { label: 'Điện cảm rò Lf', unit: 'mH', kind: 'num', decimals: 1 },
  HALL: {
    label: 'Hall sơ cấp',
    unit: '',
    kind: 'enum',
    values: ['AUTO', 'YES', 'NO'],
  },
  VCV: { label: 'Áp sạc', unit: 'V', kind: 'num', decimals: 1 },
  VOVP: { label: 'Pin quá áp', unit: 'V', kind: 'num', decimals: 1 },
  VGMAX: { label: 'Áp lưới max', unit: 'V', kind: 'num', decimals: 0 },
  VGMIN: { label: 'Áp lưới min', unit: 'V', kind: 'num', decimals: 0 },
  CVO: {
    label: 'Hiệu chỉnh áp ra',
    unit: 'V',
    kind: 'num',
    decimals: 1,
    cal: true,
  },
  CVG: {
    label: 'Hiệu chỉnh áp lưới',
    unit: 'V',
    kind: 'num',
    decimals: 1,
    cal: true,
  },
  CVB: {
    label: 'Hiệu chỉnh áp pin',
    unit: 'V',
    kind: 'num',
    decimals: 2,
    cal: true,
  },
  CII: {
    label: 'Hiệu chỉnh dòng CT inverter',
    unit: 'A',
    kind: 'num',
    decimals: 2,
    cal: true,
  },
  CIG: {
    label: 'Hiệu chỉnh dòng CT lưới',
    unit: 'A',
    kind: 'num',
    decimals: 2,
    cal: true,
  },
  FACT: { label: 'Cài đặt gốc', unit: '', kind: 'enum', values: ['1'] },
};

/** Menu password: letters / digits only (a "," or "=" would break the frame). */
export const HYBRID_ADV_PW = /^[A-Za-z0-9]{1,16}$/;

/**
 * Body of a $SETADV (without PW) from { KEY: value }: known keys only, numbers
 * as plain decimals (the STM32 checks the ranges), FACT alone. The order is
 * the one of HYBRID_ADV_KEYS (SYS first, which the STM32 applies first anyway).
 */
export function parseHybridAdvSet(input: Record<string, unknown>): {
  set: string;
  errors: HybridConfigError[];
} {
  const items = new Map<string, string>();
  const errors: HybridConfigError[] = [];
  for (const [k, v] of Object.entries(input ?? {})) {
    const key = k.toUpperCase();
    const def = HYBRID_ADV_KEYS[key];
    if (!def) {
      errors.push({ key: k, message: 'Không hỗ trợ tham số này' });
      continue;
    }
    if (def.kind === 'enum') {
      const s =
        typeof v === 'string' || typeof v === 'number'
          ? String(v).trim().toUpperCase()
          : '';
      if (def.values!.includes(s)) items.set(key, s);
      else errors.push({ key, message: 'Giá trị không hợp lệ' });
      continue;
    }
    const n = num(v);
    if (n === undefined || n < 0 || n > 9999) {
      errors.push({ key, message: 'Giá trị phải là số' });
      continue;
    }
    items.set(key, n.toFixed(def.decimals ?? 1));
  }
  if (items.has('FACT') && items.size > 1) {
    errors.push({ key: 'FACT', message: 'Cài đặt gốc phải gửi riêng' });
  }
  const set = Object.keys(HYBRID_ADV_KEYS)
    .filter((k) => items.has(k))
    .map((k) => `${k}=${items.get(k)}`)
    .join(',');
  return { set, errors };
}

/** One bar of the hybrid energy chart (Wh). */
export interface HybridEnergyBar {
  /** "YYYY-MM-DD" (days of a month) or "YYYY-MM" (months of a year). */
  key: string;
  edis: number;
  echg: number;
  eimp: number;
  eexp: number;
}

/**
 * Bars of the energy chart from daily rows (Wh): every day of `month`
 * (1-12), or every month of `year` when `month` is absent. Missing days /
 * months are zero bars, so the chart always has a full axis.
 */
export function hybridEnergyBars(
  days: {
    day: string;
    edis: number;
    echg: number;
    eimp: number;
    eexp: number;
  }[],
  year: number,
  month?: number,
): HybridEnergyBar[] {
  const pad = (n: number) => String(n).padStart(2, '0');
  const keys: string[] = [];
  if (month) {
    const n = new Date(Date.UTC(year, month, 0)).getUTCDate();
    for (let d = 1; d <= n; d++) keys.push(`${year}-${pad(month)}-${pad(d)}`);
  } else {
    for (let m = 1; m <= 12; m++) keys.push(`${year}-${pad(m)}`);
  }
  const bars = new Map<string, HybridEnergyBar>(
    keys.map((key) => [key, { key, edis: 0, echg: 0, eimp: 0, eexp: 0 }]),
  );
  for (const d of days) {
    const b = bars.get(month ? d.day : d.day.slice(0, 7));
    if (!b) continue;
    b.edis += d.edis;
    b.echg += d.echg;
    b.eimp += d.eimp;
    b.eexp += d.eexp;
  }
  return keys.map((k) => bars.get(k)!);
}

/**
 * Board with the 2 x 1M battery divider ($INFO HW "F303CB-LF-1M" /
 * "F303CB-LF-UCC-1M", STM32 5.4.40-1m): VBMAX 145.3 V instead of 69.9 V, so
 * SYS=60 is no longer clamped (Batt max 75 V) and SYS=72 is accepted
 * (Batt max 90 V, CV 84.75 V). VBMAX >= 100 V also tells, should HW be
 * missing.
 */
export function hybridDivider1M(
  d?: { info?: Record<string, string>; cfg?: Record<string, string> } | null,
): boolean {
  const hw = String(d?.info?.HW ?? '')
    .trim()
    .toUpperCase();
  if (hw.endsWith('-1M')) return true;
  const vbmax = Number(d?.cfg?.VBMAX);
  return Number.isFinite(vbmax) && vbmax >= 100;
}
