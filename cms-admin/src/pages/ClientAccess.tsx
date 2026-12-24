import React, { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import Segmented from '../components/Segmented';
import { decideClient, getClientAccess, setClientAccessMode } from '../services/api';
import type { ClientAccess as Data, ClientDecision } from '../services/api';
import './ClientAccess.css';

const time = (s: string | null) => (s ? new Date(s).toLocaleString('vi-VN') : '—');

const errText = (e: unknown) => {
  const m = (e as { response?: { data?: { message?: unknown } } })?.response?.data?.message;
  return typeof m === 'string' ? m : 'Không thực hiện được, vui lòng thử lại';
};

/**
 * "Thiết bị lạ": clients that signed in with a customer's app account but are
 * neither our app nor our web. Never touches the customer's machine (that is
 * what "Danh sách chặn" does).
 */
const ClientAccess: React.FC = () => {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const run = async (call: () => Promise<{ data: Data }>) => {
    setBusy(true);
    setError('');
    try {
      setData((await call()).data);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    void run(getClientAccess);
  }, []);

  const pickMode = (mode: Data['mode']) => {
    if (!data || busy || mode === data.mode) {
      setConfirming(false);
      return;
    }
    if (mode === 'block') setConfirming(true);
    else void run(() => setClientAccessMode('watch'));
  };

  const willBlock = data?.clients.filter((c) => c.decision === 'default').length ?? 0;

  return (
    <div className="page ca-page">
      <h1>Thiết bị lạ</h1>
      <p className="ca-lead">
        Thiết bị đăng nhập bằng tài khoản của khách nhưng không phải app hay web GTI Control, ví dụ màn hình của bên
        khác. Chặn ở đây không ảnh hưởng tới app, web và máy của khách.
      </p>

      {error && (
        <div className="ca-card ca-error" role="alert">
          {error}
        </div>
      )}

      {data && (
        <>
          <div className="ca-card">
            <div className="ca-mode">
              <div>
                <h3>Với mọi thiết bị lạ</h3>
                <span className="ca-muted">
                  {data.mode === 'block' ? 'Đang chặn tất cả, trừ thiết bị được cho phép.' : 'Chỉ theo dõi, không chặn.'}
                  {data.modeAt && ` Đổi lúc ${time(data.modeAt)}${data.modeBy ? ` bởi ${data.modeBy}` : ''}.`}
                </span>
              </div>
              <Segmented
                ariaLabel="Chế độ với thiết bị lạ"
                value={data.mode}
                onChange={pickMode}
                options={[
                  { value: 'watch', label: 'Theo dõi', disabled: busy },
                  { value: 'block', label: 'Chặn tất cả', disabled: busy },
                ]}
              />
            </div>
            {confirming && (
              <div className="ca-confirm">
                <p>
                  Chặn tất cả thiết bị lạ? <b>{willBlock}</b> thiết bị trong danh sách sẽ ngừng nhận dữ liệu sau vài
                  phút, thiết bị lạ mới cũng bị chặn. Bạn có thể tắt lại bất cứ lúc nào.
                </p>
                <div className="ca-actions">
                  <button
                    className="btn btn-danger"
                    disabled={busy}
                    onClick={() => {
                      setConfirming(false);
                      void run(() => setClientAccessMode('block'));
                    }}
                  >
                    Chặn tất cả
                  </button>
                  <button className="btn btn-secondary" onClick={() => setConfirming(false)}>
                    Huỷ
                  </button>
                </div>
              </div>
            )}
          </div>

          {!data.mqttNamesSeenAt && (
            <div className="ca-card ca-warn">
              Máy chủ MQTT chưa gửi tên thiết bị nào, nên phần số liệu trực tiếp chưa theo dõi và chưa chặn được. Nếu
              app đang có người dùng mà dòng này vẫn còn sau vài phút, cần kiểm tra cấu hình Mosquitto.
            </div>
          )}

          <div className="ca-actions" style={{ marginBottom: 12 }}>
            <button className="btn btn-secondary" disabled={busy} onClick={() => void run(getClientAccess)}>
              <RefreshCw size={16} /> Tải lại
            </button>
          </div>

          <div className="table-container">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Thiết bị</th>
                  <th>Tài khoản khách</th>
                  <th>Máy đang xem</th>
                  <th>Thấy lần cuối</th>
                  <th>Hiện tại</th>
                  <th>Xử lý</th>
                </tr>
              </thead>
              <tbody>
                {data.clients.map((c) => (
                  <tr key={c.id}>
                    <td>
                      <div className="ca-name">{c.client}</div>
                      <span className="ca-muted">{c.channel === 'mqtt' ? 'Số liệu trực tiếp (MQTT)' : 'API'}</span>
                    </td>
                    <td>
                      <div>{c.ownerEmail || '—'}</div>
                      <span className="ca-muted ca-mono">{c.userId}</span>
                    </td>
                    <td>{c.lastDeviceId || '—'}</td>
                    <td>
                      <div>{time(c.lastSeenAt)}</div>
                      <span className="ca-muted">Từ {time(c.firstSeenAt)}</span>
                    </td>
                    <td>
                      <span className={`ca-pill ${c.blocked ? 'off' : 'on'}`}>{c.blocked ? 'Đang chặn' : 'Được dùng'}</span>
                    </td>
                    <td>
                      <select
                        className="ca-select"
                        aria-label={`Xử lý ${c.client}`}
                        value={c.decision}
                        disabled={busy}
                        onChange={(e) => {
                          const decision = e.target.value as ClientDecision;
                          void run(() => decideClient(c.id, decision));
                        }}
                      >
                        <option value="default">Theo chế độ chung</option>
                        <option value="block">Luôn chặn</option>
                        <option value="allow">Luôn cho phép</option>
                      </select>
                    </td>
                  </tr>
                ))}
                {data.clients.length === 0 && (
                  <tr>
                    <td colSpan={6} className="empty-state">
                      Chưa thấy thiết bị lạ nào
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </>
      )}
      {!data && !error && <div className="loading">Đang tải…</div>}
    </div>
  );
};

export default ClientAccess;
