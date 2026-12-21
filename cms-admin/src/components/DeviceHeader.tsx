import React from 'react';
import { Link } from 'react-router-dom';
import { ChevronRight, Wifi, WifiOff } from 'lucide-react';
import DeviceKindIcon, { type DeviceKind } from './DeviceKindIcon';

const KIND_LABEL: Record<DeviceKind, { label: string; to: string }> = {
  inverter: { label: 'Hoà lưới', to: '/devices' },
  hybrid: { label: 'Hybrid', to: '/hybrids' },
  charger: { label: 'Bộ sạc', to: '/chargers' },
};

/**
 * Đầu trang chi tiết thiết bị (theo thiết kế CMS mới): đường dẫn, ô biểu tượng
 * loại máy, tên, nhãn trạng thái / kết nối MQTT, thông tin chủ máy và các nút.
 */
const DeviceHeader: React.FC<{
  kind: DeviceKind;
  deviceId: string;
  name?: string | null;
  /** Máy đang gửi dữ liệu (undefined = không rõ). */
  online?: boolean;
  /** Kết nối MQTT xem trực tiếp của trang. */
  live: boolean;
  tags?: React.ReactNode[];
  sub?: React.ReactNode;
  actions?: React.ReactNode;
}> = ({ kind, deviceId, name, online, live, tags, sub, actions }) => {
  const k = KIND_LABEL[kind];
  return (
    <header className="dh">
      <nav className="dh-crumb" aria-label="Đường dẫn">
        <Link to="/devices">Thiết bị</Link>
        <ChevronRight size={14} />
        <Link to={k.to}>{k.label}</Link>
        <ChevronRight size={14} />
        <span className="monospace">{deviceId}</span>
      </nav>
      <div className="dh-row">
        <div className="dh-main">
          <span className={`dh-tile k-${kind}`}>
            <DeviceKindIcon kind={kind} size={28} />
          </span>
          <div className="dh-text">
            <div className="dh-title">
              <h1>{name || deviceId}</h1>
              {online !== undefined && (
                <span className={`status-badge ${online ? 'active' : 'inactive'}`}>{online ? 'Online' : 'Offline'}</span>
              )}
              <span className={`dh-live ${live ? 'on' : ''}`} title="Kết nối MQTT xem trực tiếp">
                {live ? <Wifi size={13} /> : <WifiOff size={13} />}
                {live ? 'MQTT trực tiếp' : 'MQTT chưa kết nối'}
              </span>
              {tags}
            </div>
            {sub && <p className="dh-sub">{sub}</p>}
          </div>
        </div>
        {actions && <div className="dh-actions">{actions}</div>}
      </div>
    </header>
  );
};

export default DeviceHeader;
