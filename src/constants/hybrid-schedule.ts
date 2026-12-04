// Hourly schedule of PMAX / VEXP for a hybrid (PROTOCOL_HINVLF_V1.md §14).
// The ESP32 keeps and runs it (NVS + NTP); the server keeps the customer's
// copy with a version number, sends it on cmd/action {cmd:"SCHED"} and
// re-sends it whenever the device reports another VER in its $SCHED line.

export const HOURLY_MAX_SLOTS = 6;
/** ESP32 firmware that runs the schedule. */
export const HOURLY_MIN_ESP_FW = '1.3.11';

export interface HybridHourlySlot {
  /** "HH:MM" local time (UTC+7). */
  from: string;
  /** "HH:MM", exclusive; earlier than `from` = crosses midnight. */
  to: string;
  PMAX: number;
  VEXP: number;
}

export interface HybridHourlySchedule {
  ver: number;
  en: boolean;
  /** Outside every slot (mac_dinh). */
  def: { PMAX: number; VEXP: number };
  slots: HybridHourlySlot[];
  updatedAt?: Date;
}

export interface HourlyLimits {
  /** PMAX cap from SYS (hybridPowerCap). */
  cap: number;
  /** $CFG VCUT / VCV: VEXP must stay between them. */
  vcut?: number;
  vcv?: number;
}

export interface HourlyError {
  key: string;
  message: string;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function hhmmToMin(s: unknown): number | null {
  const m = typeof s === 'string' ? HHMM.exec(s.trim()) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function minToHhmm(m: number): string {
  const h = Math.floor(m / 60);
  const mm = m % 60;
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/** Minutes of a slot [from, to) on a 24 h circle. */
function slotMinutes(from: number, to: number): number[] {
  const out: number[] = [];
  for (let m = from; m !== to; m = (m + 1) % 1440) out.push(m);
  return out;
}

/** Index of the slot holding `minute` (0..1439), -1 = defaults. */
export function hourlySlotAt(
  s: Pick<HybridHourlySchedule, 'slots'>,
  minute: number,
): number {
  return s.slots.findIndex((k) => {
    const a = hhmmToMin(k.from);
    const b = hhmmToMin(k.to);
    if (a === null || b === null) return false;
    return a < b ? minute >= a && minute < b : minute >= a || minute < b;
  });
}

const round1 = (v: number) => Math.round(v * 10) / 10;

/**
 * Validate what the app sent: { en, def: {PMAX, VEXP}, slots: [{from, to,
 * PMAX, VEXP}] }. PMAX 500 – cap (SYS), VEXP VCUT – VCV (0.1 V step), at most
 * 6 slots, none empty, none overlapping (crossing midnight is fine).
 */
export function parseHourlyInput(
  input: unknown,
  limits: HourlyLimits,
): {
  value?: Omit<HybridHourlySchedule, 'ver' | 'updatedAt'>;
  errors: HourlyError[];
} {
  const errors: HourlyError[] = [];
  const o =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : {};
  const vlo = limits.vcut ?? 5;
  const vhi = limits.vcv ?? 99.9;
  const pair = (
    raw: unknown,
    key: string,
  ): { PMAX: number; VEXP: number } | null => {
    const r =
      raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const p = Number(r.PMAX);
    const v = Number(r.VEXP);
    let ok = true;
    if (
      !Number.isFinite(p) ||
      !Number.isInteger(p) ||
      p < 500 ||
      p > limits.cap
    ) {
      errors.push({
        key: `${key}.PMAX`,
        message: `Công suất tối đa 500 – ${limits.cap} W`,
      });
      ok = false;
    }
    if (!Number.isFinite(v) || round1(v) < vlo || round1(v) > vhi) {
      errors.push({
        key: `${key}.VEXP`,
        message: `Mức giữ áp pin ${vlo} – ${vhi} V`,
      });
      ok = false;
    }
    return ok ? { PMAX: p, VEXP: round1(v) } : null;
  };

  const def = pair(o.def, 'def');
  const rawSlots = Array.isArray(o.slots) ? o.slots : [];
  if (rawSlots.length > HOURLY_MAX_SLOTS) {
    errors.push({
      key: 'slots',
      message: `Tối đa ${HOURLY_MAX_SLOTS} khung giờ`,
    });
  }
  const used = new Array<number>(1440).fill(-1);
  const slots: HybridHourlySlot[] = [];
  rawSlots.slice(0, HOURLY_MAX_SLOTS).forEach((raw, i) => {
    const r =
      raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const a = hhmmToMin(r.from);
    const b = hhmmToMin(r.to);
    const key = `slots.${i}`;
    if (a === null || b === null) {
      errors.push({ key: `${key}.time`, message: 'Giờ dạng HH:MM' });
      return;
    }
    if (a === b) {
      errors.push({
        key: `${key}.time`,
        message: 'Giờ bắt đầu và kết thúc phải khác nhau',
      });
      return;
    }
    const clash = slotMinutes(a, b).find((m) => used[m] >= 0);
    if (clash !== undefined) {
      errors.push({
        key: `${key}.time`,
        message: `Trùng với khung ${used[clash] + 1}`,
      });
      return;
    }
    const v = pair(r, key);
    if (!v) return;
    slotMinutes(a, b).forEach((m) => (used[m] = i));
    slots.push({ from: minToHhmm(a), to: minToHhmm(b), ...v });
  });
  if (errors.length || !def) return { errors };
  return { value: { en: o.en === true, def, slots }, errors };
}

/** cmd/action payload for the ESP32 (net_mqtt.cpp schedApplyJson). */
export function hourlyCommand(s: HybridHourlySchedule) {
  return {
    cmd: 'SCHED' as const,
    v: s.ver,
    en: s.en ? 1 : 0,
    d: [s.def.PMAX, s.def.VEXP],
    k: s.slots.map((k) => [
      hhmmToMin(k.from) ?? 0,
      hhmmToMin(k.to) ?? 0,
      k.PMAX,
      k.VEXP,
    ]),
  };
}

/** One line for the activity log. */
export function hourlyAuditText(s: Omit<HybridHourlySchedule, 'ver'>): string {
  const v = (x: number) => String(x).replace('.', ',');
  const head = `${s.en ? 'Bật' : 'Tắt'} lịch theo giờ`;
  const parts = [
    `ngoài khung ${s.def.PMAX} W / ${v(s.def.VEXP)} V`,
    ...s.slots.map((k) => `${k.from}–${k.to} ${k.PMAX} W / ${v(k.VEXP)} V`),
  ];
  return `${head}: ${parts.join('; ')}`;
}
