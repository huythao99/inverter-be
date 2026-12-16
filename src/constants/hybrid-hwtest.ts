import { compareFirmwareVersions } from '../services/firmware.service';

/**
 * Hardware test started from the app (STM32 >= 5.4.41, PROTOCOL_HINVLF_V1
 * "Thay đổi firmware 5.4.41"): relay open, the H-bridge makes an open-loop
 * sine of V Vrms; $HWT every second while ST=RUN, then the result. The ESP32
 * (>= 1.3.14) does STOP -> HWTEST -> RUN again by itself.
 */
export const HWTEST_MIN_ESP_FW = '1.3.14';
export const HWTEST_MIN_STM_FW = '5.4.41';
export const HWTEST_DEFAULT_V = 100;
export const HWTEST_MIN_V = 10;
export const HWTEST_MAX_V = 180;
/** A $HWT ST=RUN older than this no longer proves the test runs. */
export const HWT_FRESH_MS = 5_000;

export type HwtLevel = 'ok' | 'warn' | 'bad' | 'info';

/** F in $HWT (same numbers as F on the LCD). */
export const HWT_FAULT_TEXT: Record<string, string> = {
  '1': 'Quá dòng phần cứng',
  '2': 'Quá dòng sơ cấp',
  '3': 'Pin quá áp',
  '4': 'Pin yếu',
  '5': 'Bão hoà biến áp',
};

/** Refusals of $CMD,HWTEST (the ESP32 also sends TIMEOUT / RUNNING / LOCAL). */
export const HWTEST_NAK_TEXT: Record<string, string> = {
  VALUE: 'Áp kiểm thử không hợp lệ (10 – 180 V).',
  RANGE: 'Áp kiểm thử không hợp lệ (10 – 180 V).',
  LOCAL: 'Máy đang đặt "Cài đặt từ = MÁY": chọn APP trên máy rồi thử lại.',
  RUNNING: 'Máy chưa dừng hẳn, thử lại sau vài giây.',
  VBAT: 'Áp pin thấp hơn mức Pin chạy lại: sạc pin rồi thử lại.',
  BUSY: 'Có người đang bấm menu trên máy (màn hình phải ở trang chính), hoặc đang có phép kiểm thử khác.',
  LOCKED: 'Máy đang bị khoá, sai firmware hoặc lỗi khởi động phần cứng.',
  UNSUP: 'Firmware STM32 chưa hỗ trợ kiểm thử từ xa (cần 5.4.41 trở lên).',
  TIMEOUT: 'Máy không trả lời lệnh kiểm thử.',
};

export function hwtestNakText(err?: string | null): string {
  return (
    HWTEST_NAK_TEXT[err ?? ''] ?? `Máy từ chối lệnh kiểm thử (${err ?? '?'}).`
  );
}

const num = (v: string | undefined) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) ? n : null;
};

/** Conclusion of a finished test (protocol table "Gợi ý câu kết luận"). */
export function hwtVerdict(
  hwt: Record<string, string> | null | undefined,
): { level: HwtLevel; text: string; ratio: number | null } | null {
  const st = hwt?.ST;
  if (!hwt || !st || st === 'NONE' || st === 'RUN') return null;
  const vo = num(hwt.VO);
  const vx = num(hwt.VX);
  const ratio = vo !== null && vx !== null && vx > 1 ? vo / vx : null;
  const v = (n: number | null) => (n === null ? '?' : n.toFixed(1));
  switch (st) {
    case 'DONE':
      if (ratio === null)
        return { level: 'info', text: 'Test đã dừng.', ratio };
      if (ratio >= 0.9)
        return {
          level: 'ok',
          text: 'Cầu H và mạch lái phát bình thường.',
          ratio,
        };
      if (ratio >= 0.6)
        return {
          level: 'warn',
          text: 'Cầu H phát được nhưng áp ra lệch: kiểm tra tỉ số biến áp n trong cài đặt nâng cao (hệ 24 V để n = 18 thì ra ~0,74 dù máy tốt).',
          ratio,
        };
      return {
        level: 'bad',
        text: `Áp ra chỉ ${v(vo)} / ${v(vx)} V: còn tải ở cổng LOAD, hoặc mất xung một nhánh MOSFET / mạch lái.`,
        ratio,
      };
    case 'LOW':
      return {
        level: 'bad',
        text: `Áp ra chỉ ${v(vo)} / ${v(vx)} V: còn tải ở cổng LOAD, hoặc mất xung một nhánh MOSFET / mạch lái.`,
        ratio,
      };
    case 'FAULT':
      if (hwt.F === '1')
        return {
          level: 'bad',
          text: 'Quá dòng phần cứng ngay khi phát: nghi MOSFET ngắn hoặc mạch lái hỏng.',
          ratio,
        };
      return {
        level: 'bad',
        text: `Máy cắt vì lỗi: ${HWT_FAULT_TEXT[hwt.F ?? ''] ?? `F${hwt.F ?? '?'}`}.`,
        ratio,
      };
    case 'VBAT':
      return {
        level: 'warn',
        text: 'Áp pin tụt trong lúc kiểm thử: kiểm tra pin / dây pin.',
        ratio,
      };
    case 'REFUSED':
      return {
        level: 'warn',
        text: 'Máy chưa dừng hẳn hoặc pin yếu: thử lại sau vài giây.',
        ratio,
      };
    default:
      return { level: 'info', text: `Kết quả: ${st}.`, ratio };
  }
}

/** ADC pins (mV): AC channels sit around 1650; ~0 or ~3300 = broken. */
const HWT_AC_PINS: [string, string][] = [
  ['MVO', 'Đo áp ra'],
  ['MVG', 'Đo áp lưới'],
  ['MII', 'CT inverter'],
  ['MIG', 'CT lưới'],
];

export function hwtPinChecks(hwt: Record<string, string> | null | undefined) {
  return HWT_AC_PINS.flatMap(([key, label]) => {
    const mv = num(hwt?.[key]);
    if (mv === null) return [];
    return [{ key, label, mv, ok: mv > 1250 && mv < 2050 }];
  });
}

export function stmSupportsHwtest(fw?: string | null): boolean | null {
  if (!fw) return null;
  return compareFirmwareVersions(fw, HWTEST_MIN_STM_FW) >= 0;
}

export function espSupportsHwtest(fw?: string | null): boolean {
  return !!fw && compareFirmwareVersions(fw, HWTEST_MIN_ESP_FW) >= 0;
}

/** Test state for the app / web / CMS (polled every second while open). */
export function hybridHwtestView(
  d:
    | {
        hwt?: Record<string, string> | null;
        hwtAt?: Date | string | null;
        hwtRequestAt?: Date | string | null;
        hwtUnsupportedFw?: string | null;
        tlm?: Record<string, string> | null;
        tlmAt?: Date | string | null;
        cfg?: Record<string, string> | null;
        info?: Record<string, string> | null;
        lastNak?: {
          of: string;
          err: string;
          at: Date | string;
        } | null;
        status?: string | null;
      }
    | null
    | undefined,
  espFw: string | null | undefined,
  now = Date.now(),
) {
  const t = (x?: Date | string | null) => (x ? new Date(x).getTime() : 0);
  const fw = d?.info?.FW ?? null;
  const stmOk =
    d?.hwtUnsupportedFw && d.hwtUnsupportedFw === fw
      ? false
      : stmSupportsHwtest(fw);
  const hwt = d?.hwt ?? null;
  const hwtAt = t(d?.hwtAt);
  const requestAt = t(d?.hwtRequestAt);
  const tlmFresh = now - t(d?.tlmAt) < 30_000;
  const running =
    (hwt?.ST === 'RUN' && now - hwtAt < HWT_FRESH_MS) ||
    (tlmFresh && d?.tlm?.IST === 'HWTEST');
  // Refusal since the last request: "$NAK,CMD,ERR=VBAT" from the STM32
  // (of = "CMD"), or "$NAK,CMD,HWTEST,ERR=..." from the ESP32. Not once a
  // $HWT came after it (the test started on a retry).
  const n = d?.lastNak;
  const nakAt = t(n?.at);
  const nak =
    n &&
    requestAt &&
    nakAt >= requestAt &&
    hwtAt <= nakAt &&
    (n.of === 'CMD' || n.of === 'CMD HWTEST')
      ? { err: n.err, text: hwtestNakText(n.err), at: n.at }
      : null;
  return {
    stmSupported: stmOk,
    espSupported: espSupportsHwtest(espFw),
    stmFw: fw,
    espFw: espFw ?? null,
    online: d?.status === 'online',
    src: d?.tlm?.SRC ?? d?.cfg?.SRC ?? null,
    st: d?.tlm?.ST ?? null,
    ist: d?.tlm?.IST ?? null,
    running,
    hwt,
    hwtAt: d?.hwtAt ?? null,
    requestAt: d?.hwtRequestAt ?? null,
    // Result of the test started after the last request (or of any test, e.g.
    // started on the LCD, when nobody asked from here).
    verdict: running ? null : hwtVerdict(hwt),
    pins: hwtPinChecks(hwt),
    nak,
  };
}
