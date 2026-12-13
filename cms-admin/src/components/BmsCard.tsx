import React, { useEffect, useState } from 'react';
import { setHybridBmsBle } from '../services/api';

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

// JK: REQ carries the charge / discharge MOSFET state (bit7 / bit6).
const jkSwitchText = (hex: string | undefined) => {
  const v = parseInt(hex ?? '', 16);
  if (Number.isNaN(v)) return hex ?? '—';
  return `Sạc ${v & 0x80 ? 'BẬT' : 'TẮT'}, xả ${v & 0x40 ? 'BẬT' : 'TẮT'}`;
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
  // JK over Bluetooth (ESP32 build esp32dev_jkble)
  ['CELLS', 'Số cell', ''],
  ['VMIN', 'Cell thấp nhất', 'V'],
  ['VMAX', 'Cell cao nhất', 'V'],
  ['TMOS', 'Nhiệt MOSFET', '°C'],
  ['T2', 'Nhiệt độ 2', '°C'],
  ['CAP', 'Dung lượng còn', 'Ah'],
  ['FULL', 'Dung lượng danh định', 'Ah'],
  ['CYC', 'Số chu kỳ', ''],
  ['ERR', 'Lỗi JK', ''],
];

// JK error bitmask (JK02, from esphome-jk-bms). Bit 3 (current sensor anomaly)
// is reported all the time: not shown.
const JK_ERR: [number, string][] = [
  [0, 'Điện trở dây cân bằng'],
  [1, 'MOSFET quá nhiệt'],
  [2, 'Số cell khác cài đặt'],
  [4, 'Pin đã sạc đầy'],
  [5, 'Pack quá áp'],
  [6, 'Quá dòng sạc'],
  [7, 'Ngắn mạch khi sạc'],
  [8, 'Quá nhiệt khi sạc'],
  [9, 'Nhiệt thấp khi sạc'],
  [10, 'Lỗi giao tiếp bộ đồng xử lý'],
  [11, 'Cell thấp áp'],
  [12, 'Pack thấp áp'],
  [13, 'Quá dòng xả'],
  [14, 'Ngắn mạch khi xả'],
  [15, 'Quá nhiệt khi xả'],
  [16, 'MOSFET sạc bất thường'],
  [17, 'MOSFET xả bất thường'],
  [21, 'Pin quá nhiệt'],
  [22, 'Cảm biến nhiệt bất thường'],
  [23, 'Module PL bất thường'],
];

const jkErrText = (hex: string | undefined) => {
  if (hex === undefined) return '—';
  const v = parseInt(hex, 16);
  if (Number.isNaN(v)) return hex;
  const names = JK_ERR.filter(([b]) => (v >>> b) & 1).map(([, n]) => n);
  return names.length ? `${names.join(', ')} (${hex})` : `Không (${hex})`;
};

/** JK BMS over Bluetooth (ESP32 build esp32dev_jkble only; others ignore it). */
const BleControls: React.FC<{ userId: string; deviceId: string }> = ({
  userId,
  deviceId,
}) => {
  const [mac, setMac] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const send = async (body: { mac?: string; pause?: number }, done: string) => {
    setBusy(true);
    setMsg('');
    try {
      await setHybridBmsBle(userId, deviceId, body);
      setMsg(done);
    } catch (e) {
      const m = (e as { response?: { data?: { message?: string } } })?.response
        ?.data?.message;
      setMsg(`Không gửi được: ${m ?? 'lỗi mạng'}`);
    } finally {
      setBusy(false);
    }
  };
  const valid = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/.test(mac.trim());
  return (
    <details style={{ marginTop: 12 }}>
      <summary>BMS qua Bluetooth (bản ESP32 JK BLE)</summary>
      <p className="muted" style={{ fontSize: 12 }}>
        Máy tự ghép nếu xung quanh chỉ có một BMS JK. Có nhiều BMS thì nhập MAC
        (xem dòng BLE &quot;found …&quot; trong log Raw UART/CAN). BMS JK chỉ
        nhận một kết nối: muốn dùng app JK trên điện thoại thì bấm Tạm nhả.
      </p>
      <div
        style={{
          display: 'flex',
          gap: 8,
          flexWrap: 'wrap',
          alignItems: 'center',
        }}
      >
        <input
          className="inline-edit"
          placeholder="C8:47:8C:12:34:56"
          value={mac}
          onChange={(e) => setMac(e.target.value)}
          style={{ width: 190, fontFamily: 'monospace' }}
        />
        <button
          className="btn btn-primary btn-sm"
          disabled={busy || !valid}
          onClick={() =>
            send({ mac: mac.trim().toUpperCase() }, 'Đã gửi: ghép BMS này')
          }
        >
          Ghép
        </button>
        <button
          className="btn btn-secondary btn-sm"
          disabled={busy}
          onClick={() => send({ mac: '' }, 'Đã gửi: quên BMS, máy dò lại')}
        >
          Quên &amp; dò lại
        </button>
        <button
          className="btn btn-secondary btn-sm"
          disabled={busy}
          onClick={() => send({ pause: 10 }, 'Đã gửi: tạm nhả BMS 10 phút')}
        >
          Tạm nhả 10 phút
        </button>
        <button
          className="btn btn-secondary btn-sm"
          disabled={busy}
          onClick={() => send({ pause: 0 }, 'Đã gửi: nối lại')}
        >
          Nối lại
        </button>
      </div>
      {msg && (
        <p className="muted" style={{ fontSize: 12 }}>
          {msg}
        </p>
      )}
    </details>
  );
};

const BmsCard: React.FC<{
  bms: Record<string, string> | null | undefined;
  /** When the values were received (ms), live or from the server. */
  at: number | null;
  live: boolean;
  userId?: string;
  deviceId?: string;
}> = ({ bms, at, live, userId, deviceId }) => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  if (!bms) {
    return (
      <div style={{ marginTop: 16 }}>
        <p className="muted">
          BMS (CAN): chưa có dữ liệu. Cần ESP32 từ 1.3.13 và module CAN nối với
          BMS (JK: giao thức CAN = PYLON, 500k). Không thấy gì thì bật log ở tab
          Raw UART/CAN, lọc "Chỉ CAN / BMS". Bản ESP32 JK BLE: đọc BMS qua
          Bluetooth.
        </p>
        {userId && deviceId && (
          <BleControls userId={userId} deviceId={deviceId} />
        )}
      </div>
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
    if (k === 'REQ')
      return bms.ERR !== undefined ? jkSwitchText(v) : reqText(v);
    if (k === 'ERR') return jkErrText(v);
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
          ESP32 không nhận được khung nào từ BMS trong 10 s. Bật log ở tab Raw
          UART/CAN để xem CANSILENT / CANERR.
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
      {userId && deviceId && (
        <BleControls userId={userId} deviceId={deviceId} />
      )}
    </div>
  );
};

export default BmsCard;
