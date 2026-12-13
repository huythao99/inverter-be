import React, { useMemo, useState } from 'react';
import { Download, Pause, Play, Trash2 } from 'lucide-react';

import type { RawLogLine } from './raw-log';

const TAG_COLOR: Record<string, string> = {
  DATA: '#16a34a',
  ACK: '#0891b2',
  FRAME: '#2563eb',
  LEGACY: '#7c3aed',
  NOFRAME: '#d97706',
  BADCRC: '#dc2626',
  LONG: '#dc2626',
  UNKNOWN: '#d97706',
  SILENT: '#dc2626',
  STATUS: '#6b7280',
  CAN: '#0d9488',
  CANID: '#a16207',
  CANERR: '#dc2626',
  CANSILENT: '#dc2626',
  CANSTAT: '#6366f1',
  BLE: '#0d9488',
  BLEERR: '#dc2626',
  BLESTAT: '#6366f1',
};

const TAG_HELP: Record<string, string> = {
  DATA: 'Khung hợp lệ, đã gửi lên /data (app/web thấy)',
  ACK: 'STM32 xác nhận lệnh',
  FRAME: 'ESP32 gửi xuống STM32',
  LEGACY: 'ESP32 gửi khung cũ (*LOCK/*UNLOCK)',
  NOFRAME: 'Dòng không phải khung $...*XX (bị bỏ)',
  BADCRC: 'Sai CRC (bị bỏ)',
  LONG: `Dòng quá dài, không có xuống dòng (bị bỏ)`,
  UNKNOWN: 'Loại khung lạ (không gửi lên /data)',
  SILENT: 'UART im lặng',
  STATUS: 'Heartbeat của ESP32',
  CAN: 'Khung CAN Pylontech từ BMS (byte + giá trị đã giải mã)',
  CANID: 'Khung CAN id khác / 29-bit / RTR: BMS không nói giao thức Pylontech?',
  CANERR: 'Lỗi CAN: bus-off, error passive, lỗi bus, hàng đợi đầy, driver không chạy',
  CANSILENT: 'Không có khung CAN nào: kiểm tra dây CAN_H/CAN_L, GND, tốc độ 500k, giao thức CAN của JK = PYLON',
  CANSTAT: 'Trạng thái bộ CAN của ESP32 và bộ đếm (rx, tec/rec, txfail, missed, buserr)',
  BLE: 'BMS JK qua Bluetooth: dò, ghép, kết nối, thông tin máy, số đo',
  BLEERR: 'Lỗi Bluetooth: không thấy BMS, kết nối hỏng, mất dữ liệu',
  BLESTAT: 'Trạng thái Bluetooth + bộ nhớ ESP32 (heap, min, blk) mỗi 30 s',
};

const PROBLEM_TAGS = ['NOFRAME', 'BADCRC', 'LONG', 'UNKNOWN', 'SILENT', 'CANERR', 'CANSILENT', 'CANID', 'BLEERR'];
/** CAN debug lines + the $BMS frames the ESP32 sends to /data. */
const isCanLine = (l: RawLogLine) =>
  l.tag.startsWith('CAN') || l.tag.startsWith('BLE') || l.text.startsWith('$BMS');

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return `${d.toLocaleTimeString('vi-VN', { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};

/**
 * Terminal-like UART log: what the STM32 sent (RX), what the ESP32 sent (TX),
 * and why a line did not reach /data. Newest on top.
 */
const RawLogPanel: React.FC<{
  lines: RawLogLine[];
  paused: boolean;
  onPause: (p: boolean) => void;
  onClear: () => void;
  deviceId: string;
}> = ({ lines, paused, onPause, onClear, deviceId }) => {
  const [filter, setFilter] = useState('');
  const [hideTlm, setHideTlm] = useState(false);
  const [hideStatus, setHideStatus] = useState(true);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [onlyCan, setOnlyCan] = useState(false);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return lines.filter((l) => {
      if (hideTlm && l.text.startsWith('$TLM')) return false;
      if (hideStatus && l.tag === 'STATUS') return false;
      if (onlyProblems && !PROBLEM_TAGS.includes(l.tag.split(' ')[0])) return false;
      if (onlyCan && !isCanLine(l)) return false;
      if (f && !`${l.dir} ${l.tag} ${l.text}`.toLowerCase().includes(f)) return false;
      return true;
    });
  }, [lines, filter, hideTlm, hideStatus, onlyProblems, onlyCan]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const l of lines) {
      const k = l.tag.split(' ')[0];
      c[k] = (c[k] ?? 0) + 1;
    }
    return c;
  }, [lines]);

  const download = () => {
    const text = [...lines]
      .reverse()
      .map((l) => `${l.at}\t${l.dir}\t${l.tag}\t${l.text}`)
      .join('\n');
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${deviceId}-uart-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 8 }}>
        <input
          className="inline-edit"
          style={{ flex: '1 1 220px', minWidth: 160 }}
          placeholder="Lọc (vd: TLM, BADCRC, PINV=)…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <label className="checkbox-label">
          <input type="checkbox" checked={hideTlm} onChange={(e) => setHideTlm(e.target.checked)} /> Ẩn $TLM
        </label>
        <label className="checkbox-label">
          <input type="checkbox" checked={hideStatus} onChange={(e) => setHideStatus(e.target.checked)} /> Ẩn
          status
        </label>
        <label className="checkbox-label">
          <input type="checkbox" checked={onlyProblems} onChange={(e) => setOnlyProblems(e.target.checked)} />{' '}
          Chỉ dòng lỗi
        </label>
        <label className="checkbox-label">
          <input type="checkbox" checked={onlyCan} onChange={(e) => setOnlyCan(e.target.checked)} /> Chỉ CAN / BMS
        </label>
        <button className="btn btn-secondary btn-sm" onClick={() => onPause(!paused)}>
          {paused ? <Play size={14} /> : <Pause size={14} />}
          {paused ? 'Tiếp tục' : 'Tạm dừng'}
        </button>
        <button className="btn btn-secondary btn-sm" onClick={download} disabled={lines.length === 0}>
          <Download size={14} /> .txt
        </button>
        <button className="btn btn-secondary btn-sm" onClick={onClear}>
          <Trash2 size={14} /> Xoá
        </button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 12, marginBottom: 8 }}>
        {Object.entries(counts).map(([k, n]) => (
          <span key={k} title={TAG_HELP[k] ?? ''} style={{ color: TAG_COLOR[k] ?? '#374151' }}>
            {k}: <b>{n}</b>
          </span>
        ))}
        <span className="muted">
          · hiển thị {shown.length}/{lines.length}
          {paused ? ' · ĐANG TẠM DỪNG' : ''}
        </span>
      </div>

      <div
        style={{
          background: '#0f172a',
          color: '#e2e8f0',
          borderRadius: 8,
          padding: 10,
          height: 560,
          overflow: 'auto',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          fontSize: 12,
          lineHeight: 1.5,
        }}
      >
        {shown.length === 0 ? (
          <div style={{ color: '#94a3b8' }}>Chưa có dòng nào. Đợi thiết bị gửi, hoặc khởi động lại máy để xem $INFO / $CFG.</div>
        ) : (
          shown.slice(0, 1500).map((l) => (
            <div key={l.id} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>
              <span style={{ color: '#64748b' }}>{fmtTime(l.at)} </span>
              <span style={{ color: l.dir === 'TX' ? '#60a5fa' : l.dir === 'SYS' ? '#94a3b8' : '#a3e635' }}>
                {l.dir}{' '}
              </span>
              <span
                title={TAG_HELP[l.tag.split(' ')[0]] ?? ''}
                style={{ color: TAG_COLOR[l.tag.split(' ')[0]] ?? '#fbbf24', fontWeight: 600 }}
              >
                {l.tag.padEnd(7)}{' '}
              </span>
              <span>{l.text}</span>
              {l.text.length > 0 && (
                <span style={{ color: '#64748b' }}> ({l.text.length})</span>
              )}
            </div>
          ))
        )}
      </div>
      <p className="muted" style={{ fontSize: 12, marginTop: 6 }}>
        RX = STM32 → ESP32, TX = ESP32 → STM32. Dòng DATA là khung hợp lệ đã lên /data (app/web thấy); các nhãn
        NOFRAME / BADCRC / LONG / UNKNOWN là dòng ESP32 nhận được nhưng không chuyển lên. Số trong ngoặc là độ dài
        dòng. Các nhãn CAN… là bus CAN tới BMS (ESP32 từ 1.3.13): CAN = khung Pylontech, CANID = khung lạ, CANERR /
        CANSILENT = lỗi hoặc không có khung, CANSTAT = bộ đếm. /raw giới hạn 10 dòng/giây.
      </p>
    </div>
  );
};

export default RawLogPanel;
