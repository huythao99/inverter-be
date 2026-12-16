import React, { useCallback, useEffect, useState } from 'react';
import {
  getHybridHwtest,
  setHybridHwtest,
  type HybridHwtest,
} from '../services/api';

// Test phần cứng từ xa (STM32 >= 5.4.41, ESP32 >= 1.3.14): relay mở, cầu H
// phát sin hở vòng V Vrms; $HWT mỗi giây rồi kết quả. ESP32 tự STOP máy
// trước và RUN lại sau. Số đo là số thô của chu kỳ gần nhất (không lọc).

const ST_LABEL: Record<string, string> = {
  NONE: 'Chưa kiểm thử từ lúc STM32 khởi động',
  RUN: 'Đang phát',
  DONE: 'Dừng bình thường',
  LOW: 'Máy tự cắt vì áp ra thấp',
  FAULT: 'Máy cắt vì lỗi',
  VBAT: 'Dừng vì áp pin tụt',
  REFUSED: 'Bộ điều khiển không nhận',
};

const ROWS: [string, string, string][] = [
  ['VO', 'Áp ra đo được (VO)', 'V'],
  ['VX', 'Áp ra tính ra (VX)', 'V'],
  ['VB', 'Áp pin (VB)', 'V'],
  ['VG', 'Áp lưới AC IN (VG)', 'V'],
  ['II', 'Dòng CT inverter (II)', 'A'],
  ['IG', 'Dòng CT lưới (IG)', 'A'],
  ['IH', 'Dòng Hall sơ cấp (IH)', 'A'],
  ['T1', 'NTC1 tản nhiệt FET (T1)', '°C'],
  ['T2', 'NTC2 biến áp (T2)', '°C'],
  ['FAN', 'Quạt', '%'],
  ['F', 'Mã lỗi F', ''],
  ['MVO', 'ADC áp ra', 'mV'],
  ['MVG', 'ADC áp lưới', 'mV'],
  ['MVB', 'ADC áp pin', 'mV'],
  ['MII', 'ADC CT inverter', 'mV'],
  ['MIG', 'ADC CT lưới', 'mV'],
  ['MIH', 'ADC Hall', 'mV'],
  ['MT1', 'ADC NTC1', 'mV'],
  ['MT2', 'ADC NTC2', 'mV'],
];

const LEVEL_COLOR = {
  ok: '#15803d',
  warn: '#b45309',
  bad: '#b91c1c',
  info: '#374151',
} as const;

const errMsg = (e: unknown) =>
  (e as { response?: { data?: { message?: string } } })?.response?.data
    ?.message ?? 'lỗi mạng';

const HwTestCard: React.FC<{ userId: string; deviceId: string }> = ({
  userId,
  deviceId,
}) => {
  const [d, setD] = useState<HybridHwtest | null>(null);
  const [v, setV] = useState('100');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [watchUntil, setWatchUntil] = useState(0);

  const load = useCallback(async () => {
    try {
      const r = await getHybridHwtest(userId, deviceId);
      setD(r.data);
    } catch {
      /* keep the last view */
    }
  }, [userId, deviceId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Every second while the test runs, or right after a start was sent.
  const polling = !!d?.running || Date.now() < watchUntil;
  useEffect(() => {
    if (!polling) return;
    const t = setInterval(() => void load(), 1000);
    return () => clearInterval(t);
  }, [polling, load]);
  useEffect(() => {
    if (!watchUntil) return;
    const t = setTimeout(() => setWatchUntil(0), watchUntil - Date.now());
    return () => clearTimeout(t);
  }, [watchUntil]);

  const send = async (volts: number) => {
    if (
      volts > 0 &&
      !window.confirm(
        `Máy sẽ dừng, mở relay và phát ${volts} V ở cổng LOAD (tối đa 60 s), xong tự chạy lại.\n\n` +
          'Đã ngắt CB tải ở cổng LOAD chưa? Còn tải thì kết quả sai, và tải mất điện trong lúc kiểm thử.',
      )
    )
      return;
    setBusy(true);
    setMsg('');
    try {
      await setHybridHwtest(userId, deviceId, volts);
      setMsg(volts ? `Đã gửi: kiểm thử ${volts} V` : 'Đã gửi: dừng kiểm thử');
      if (volts) setWatchUntil(Date.now() + 30_000);
      void load();
    } catch (e) {
      setMsg(`Không gửi được: ${errMsg(e)}`);
    } finally {
      setBusy(false);
    }
  };

  if (!d) return null;
  const hwt = d.hwt;
  const vNum = Math.round(Number(v));
  const vOk = Number.isFinite(vNum) && vNum >= 10 && vNum <= 180;
  const blocker =
    d.stmSupported === false
      ? `STM32 ${d.stmFw ?? '?'} chưa hỗ trợ (cần 5.4.41).`
      : !d.espSupported
        ? `ESP32 ${d.espFw ?? '?'} chưa hỗ trợ (cần 1.3.14).`
        : !d.online
          ? 'Thiết bị offline.'
          : d.src === 'LOCAL'
            ? 'Máy đang SRC=LOCAL (Cài đặt từ = MÁY).'
            : '';
  const vo = Number(hwt?.VO);
  const vx = Number(hwt?.VX);
  const ratio =
    hwt && vx > 1 && Number.isFinite(vo)
      ? `${((vo / vx) * 100).toFixed(0)} %`
      : '—';

  return (
    <div style={{ marginTop: 20 }}>
      <h3>Kiểm thử phần cứng ($CMD,HWTEST / $HWT)</h3>
      <p className="last-updated">
        {d.running ? (
          <span className="status-badge active">Đang kiểm thử</span>
        ) : hwt?.ST ? (
          <span className="status-badge inactive">
            {ST_LABEL[hwt.ST] ?? hwt.ST}
          </span>
        ) : (
          <span className="status-badge inactive">Chưa có kết quả</span>
        )}
        {d.hwtAt && (
          <span style={{ marginLeft: 8 }}>
            $HWT lần cuối: {new Date(d.hwtAt).toLocaleString()}
          </span>
        )}
      </p>
      {d.verdict && (
        <p style={{ color: LEVEL_COLOR[d.verdict.level], fontWeight: 600 }}>
          {d.verdict.text}
        </p>
      )}
      {d.nak && (
        <p style={{ color: LEVEL_COLOR.bad }}>
          Từ chối ({d.nak.err}): {d.nak.text}
        </p>
      )}
      {d.pins
        .filter((p) => !p.ok)
        .map((p) => (
          <p key={p.key} style={{ color: LEVEL_COLOR.warn, fontSize: 13 }}>
            {p.label} ({p.key}) = {p.mv} mV, phải quanh 1650: nghi hỏng mạch đo
            / op-amp.
          </p>
        ))}
      {hwt && (
        <table className="data-table">
          <tbody>
            {ROWS.filter(([k]) => hwt[k] !== undefined).map(([k, l, u]) => (
              <tr key={k}>
                <td>{l}</td>
                <td className="monospace">
                  {hwt[k]} {u}
                </td>
              </tr>
            ))}
            <tr>
              <td>VO / VX</td>
              <td className="monospace">{ratio}</td>
            </tr>
            {hwt.IH === undefined && (
              <tr>
                <td>Hall</td>
                <td className="muted">Không lắp</td>
              </tr>
            )}
          </tbody>
        </table>
      )}
      <div
        style={{
          display: 'flex',
          gap: 8,
          flexWrap: 'wrap',
          alignItems: 'center',
          marginTop: 8,
        }}
      >
        {d.running ? (
          <button
            className="btn btn-secondary btn-sm"
            disabled={busy}
            onClick={() => void send(0)}
          >
            Dừng kiểm thử
          </button>
        ) : (
          <>
            <input
              className="inline-edit"
              type="number"
              min={10}
              max={180}
              value={v}
              onChange={(e) => setV(e.target.value)}
              style={{ width: 80 }}
            />
            <span>V</span>
            <button
              className="btn btn-primary btn-sm"
              disabled={busy || !vOk || !!blocker || polling}
              onClick={() => void send(vNum)}
            >
              {polling ? 'Đang bắt đầu…' : 'Bắt đầu kiểm thử'}
            </button>
          </>
        )}
      </div>
      {blocker && !d.running && (
        <p className="muted" style={{ fontSize: 12 }}>
          {blocker}
        </p>
      )}
      {msg && (
        <p className="muted" style={{ fontSize: 12 }}>
          {msg}
        </p>
      )}
      <p className="muted" style={{ fontSize: 12 }}>
        ESP32 tự gửi STOP → đợi ST=STOP → HWTEST, và RUN lại khi kiểm thử xong
        (nếu nó đã dừng máy). Mặc định 100 V; cầu H tốt thì VO ≈ VX, mất xung
        một nhánh còn ~½, MOSFET ngắn thì F=1 ngay.
      </p>
    </div>
  );
};

export default HwTestCard;
