import React, { useEffect, useState } from 'react';

// BMS read by the ESP32 over CAN (Pylontech protocol, JK PB etc., ESP32 >=
// 1.3.13): $BMS,ST=OK,SOC=..,V=..,I=..,T=..,CVL=..,CCL=..,DCL=..,DVL=..,
// PROT=hhhh,ALM=hhhh,N=..,REQ=hh,MFR=.. every 5 s; ST=OFFLINE when the BMS
// has been silent for 10 s.

const STALE_MS = 15_000; // no $BMS for 3 periods -> not live any more

// 0x359 flags (PROT = bytes 0-1, ALM = bytes 2-3, little endian), Pylontech.
const FLAG_BITS: [number, string][] = [
  [1, 'Quá áp cell'],
  [2, 'Thấp áp cell'],
  [3, 'Quá nhiệt'],
  [4, 'Nhiệt thấp'],
  [7, 'Quá dòng xả'],
  [8, 'Quá dòng sạc'],
  [11, 'Lỗi hệ thống / giao tiếp nội bộ'],
];

const flagText = (hex: string | undefined) => {
  if (hex === undefined) return '—';
  const v = parseInt(hex, 16);
  if (Number.isNaN(v)) return hex;
  if (v === 0) return 'Không (0000)';
  const names = FLAG_BITS.filter(([b]) => v & (1 << b)).map(([, n]) => n);
  return `${names.length ? names.join(', ') : 'Bit khác'} (${hex})`;
};

const reqText = (hex: string | undefined) => {
  if (hex === undefined) return '—';
  const v = parseInt(hex, 16);
  if (Number.isNaN(v)) return hex;
  const parts = [
    v & 0x80 ? 'Cho sạc' : 'KHÔNG cho sạc',
    v & 0x40 ? 'Cho xả' : 'KHÔNG cho xả',
    ...(v & 0x20 ? ['Yêu cầu sạc cưỡng bức I'] : []),
    ...(v & 0x10 ? ['Yêu cầu sạc cưỡng bức II'] : []),
    ...(v & 0x08 ? ['Yêu cầu sạc đầy'] : []),
  ];
  return `${parts.join(', ')} (${hex})`;
};

const ROWS: [string, string, string][] = [
  ['SOC', 'SOC', '%'],
  ['SOH', 'SOH', '%'],
  ['V', 'Điện áp pack', 'V'],
  ['I', 'Dòng (+ sạc, − xả)', 'A'],
  ['T', 'Nhiệt độ', '°C'],
  ['CVL', 'Áp sạc tối đa (CVL)', 'V'],
  ['CCL', 'Dòng sạc tối đa (CCL)', 'A'],
  ['DCL', 'Dòng xả tối đa (DCL)', 'A'],
  ['DVL', 'Áp xả tối thiểu (DVL)', 'V'],
  ['PROT', 'Bảo vệ', ''],
  ['ALM', 'Cảnh báo', ''],
  ['REQ', 'Yêu cầu', ''],
  ['N', 'Số module', ''],
  ['MFR', 'Hãng', ''],
];

const BmsCard: React.FC<{
  bms: Record<string, string> | null | undefined;
  /** When the values were received (ms), live or from the server. */
  at: number | null;
  live: boolean;
}> = ({ bms, at, live }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  if (!bms) {
    return (
      <p className="muted" style={{ marginTop: 16 }}>
        BMS (CAN): chưa có dữ liệu. Cần ESP32 từ 1.3.13 và module CAN nối với BMS (JK: giao thức CAN = PYLON, 500k).
        Không thấy gì thì bật log ở tab Raw UART/CAN, lọc "Chỉ CAN / BMS".
      </p>
    );
  }

  const offline = bms.ST === 'OFFLINE';
  const stale = at === null || now - at > STALE_MS;
  const ago = at === null ? '' : Math.round((now - at) / 1000);
  const state = offline
    ? { cls: 'inactive', text: 'BMS mất kết nối CAN (OFFLINE)' }
    : stale
      ? { cls: 'inactive', text: 'Không còn nhận $BMS' }
      : { cls: 'active', text: live ? 'Live' : 'Đang nhận' };

  const value = (k: string, unit: string) => {
    const v = bms[k];
    if (k === 'PROT' || k === 'ALM') return flagText(v);
    if (k === 'REQ') return reqText(v);
    if (v === undefined || v === '') return '—';
    return unit ? `${v} ${unit}` : v;
  };

  return (
    <div style={{ marginTop: 20 }}>
      <h3>BMS qua CAN ($BMS)</h3>
      <p className="last-updated">
        <span className={`status-badge ${state.cls}`}>{state.text}</span>
        {at !== null && (
          <span style={{ marginLeft: 8 }}>
            Lần cuối: {new Date(at).toLocaleString()} ({ago}s trước)
          </span>
        )}
      </p>
      {offline ? (
        <p className="muted">
          ESP32 không nhận được khung nào từ BMS trong 10 s. Bật log ở tab Raw UART/CAN để xem CANSILENT / CANERR.
        </p>
      ) : (
        <table className="data-table">
          <tbody>
            {ROWS.map(([k, label, unit]) => (
              <tr key={k}>
                <td>{label}</td>
                <td className="monospace">{value(k, unit)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
};

export default BmsCard;
