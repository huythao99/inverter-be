import React, { useEffect, useState, useRef } from 'react';
import { useParams } from 'react-router-dom';
import mqtt from 'mqtt';
import type { MqttClient } from 'mqtt';
import {
  getDeviceDetails,
  triggerFirmwareUpdate,
  restartDevice,
  getMqttCredentials,
} from '../services/api';
import VirtualList from '../components/VirtualList';
import StmFirmwareCard from '../components/StmFirmwareCard';
import UartDebugPanel from '../components/UartDebugPanel';
import StmProtocolCard from '../components/StmProtocolCard';
import GridTieCard from '../components/GridTieCard';
import RunSourceCard from '../components/RunSourceCard';
import { ActivityPanel, DeviceHealthPanel } from '../components/DevicePanels';
import type { StmOtaLive } from '../components/StmFirmwareCard';
import DeviceHeader from '../components/DeviceHeader';
import EnergyFlowCard, { dirOf } from '../components/EnergyFlowCard';
import {
  Cpu,
  Settings,
  Calendar,
  Activity,
  Database,
  Radio,
  WifiOff,
  Download,
  Loader2,
  RotateCcw,
  Terminal,
  HeartPulse,
  History,
} from 'lucide-react';

// MQTT WebSocket URL (broker must have WebSocket listener enabled on port 9001)
// wss://giabao-inverter.com/mqtt in production (nginx -> mosquitto 9001).
const MQTT_WS_URL = import.meta.env.VITE_MQTT_WS_URL || 'wss://giabao-inverter.com/mqtt';

interface DeviceDetailData {
  device: {
    _id: string;
    userId: string;
    deviceId: string;
    deviceName: string;
    firmwareVersion: string;
    updatedAt: string;
  } | null;
  owner?: {
    email: string | null;
    displayName: string | null;
    phoneNumber: string | null;
  };
  data: {
    value: string;
    parsedValue?: any;
    totalACapacity: number;
    totalA2Capacity: number;
    updatedAt: string;
  } | null;
  settings: {
    value: string;
    parsedValue?: any;
    updatedAt: string;
  } | null;
  schedule: {
    schedule: string;
    parsedSchedule?: any;
    updatedAt: string;
  } | null;
  dailyTotals: Array<{
    date: string;
    totalA: number;
    totalA2: number;
  }>;
}

interface RealtimeData {
  userId: string;
  deviceId: string;
  data: {
    value: string;
    parsedValue?: any;
    totalACapacity: number;
    totalA2Capacity: number;
  };
  timestamp: string;
}

// ESP32 ota/status -> label (progress % is per phase, from the device).
const OTA_LABEL: Record<string, string> = {
  starting: 'Starting...',
  started: 'Starting...',
  downloading: 'Downloading firmware...',
  installing: 'Installing firmware...',
  progress: 'Updating...',
  success: 'Update successful! Device is rebooting',
  failed: 'Update failed',
};

interface OtaStatus {
  status: 'installing' | 'success' | 'failed' | string;
  progress?: number;
  message?: string;
  timestamp: string;
}

// Helper function to safely format numbers
const formatNumber = (value: unknown, decimals = 2): string => {
  if (value === null || value === undefined) return '0.00';
  const num = typeof value === 'number' ? value : parseFloat(String(value));
  if (isNaN(num)) return '0.00';
  return num.toFixed(decimals);
};

const DeviceDetail: React.FC = () => {
  const { userId, deviceId } = useParams<{
    userId: string;
    deviceId: string;
  }>();
  const [data, setData] = useState<DeviceDetailData | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState('');
  const [activeTab, setActiveTab] = useState<
    'realtime' | 'data' | 'settings' | 'schedule' | 'totals' | 'uart' | 'health' | 'activity'
  >('realtime');

  // Firmware update state
  const [isUpdatingFirmware, setIsUpdatingFirmware] = useState(false);
  const [isRestarting, setIsRestarting] = useState(false);
  const [otaStatus, setOtaStatus] = useState<OtaStatus | null>(null);
  const [otaNotice, setOtaNotice] = useState<{ ok: boolean; text: string } | null>(null);
  // No ota/status within this long after the command -> device didn't answer.
  const otaTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [stmOta, setStmOta] = useState<StmOtaLive | null>(null);

  // Real-time state
  const [isConnected, setIsConnected] = useState(false);
  const [realtimeData, setRealtimeData] = useState<RealtimeData | null>(null);
  const [realtimeHistory, setRealtimeHistory] = useState<RealtimeData[]>([]);
  const mqttClientRef = useRef<MqttClient | null>(null);

  // Fetch initial data
  useEffect(() => {
    const fetchData = async () => {
      if (!userId || !deviceId) return;

      try {
        const res = await getDeviceDetails(userId, deviceId);
        setData(res.data);
      } catch (err: any) {
        setError(
          err.response?.data?.message || 'Failed to load device details',
        );
      } finally {
        setIsLoading(false);
      }
    };

    fetchData();
  }, [userId, deviceId]);

  // Broker account for the live view (issued by the backend after login).
  const [mqttAccount, setMqttAccount] = useState<{ username: string; password: string } | null>(null);
  useEffect(() => {
    getMqttCredentials()
      .then(setMqttAccount)
      .catch((err) => console.error('Failed to get MQTT credentials', err));
  }, []);

  // MQTT connection
  useEffect(() => {
    if (!userId || !deviceId || !mqttAccount) return;

    // Connect to MQTT broker via WebSocket
    const client = mqtt.connect(MQTT_WS_URL, {
      username: mqttAccount.username,
      password: mqttAccount.password,
      clientId: `cms-admin-${Date.now()}`,
      reconnectPeriod: 5000,
      connectTimeout: 10000,
    });

    mqttClientRef.current = client;

    client.on('connect', () => {
      setIsConnected(true);

      // Subscribe to device data topic
      const dataTopic = `inverter/${userId}/${deviceId}/data`;
      const otaTopic = `inverter/${userId}/${deviceId}/ota/status`;
      const stmOtaTopic = `inverter/${userId}/${deviceId}/stm/ota/status`;
      client.subscribe(dataTopic, { qos: 0 });
      client.subscribe(otaTopic, { qos: 1 });
      client.subscribe(stmOtaTopic, { qos: 1 });
    });

    client.on('disconnect', () => {
      setIsConnected(false);
    });

    client.on('offline', () => {
      setIsConnected(false);
    });

    client.on('error', (err) => {
      console.error('MQTT error:', err);
      setIsConnected(false);
    });

    client.on('message', (topic, message) => {
      try {
        const messageStr = message.toString();

        // Clean control characters from the message
        const cleanedStr = messageStr.replace(/[\x00-\x1F\x7F]/g, '');

        // STM32 FOTA status (must be checked before the ESP32 OTA topic,
        // which has the same '/ota/status' suffix)
        if (topic.endsWith('/stm/ota/status')) {
          try {
            const p = JSON.parse(cleanedStr);
            if (typeof p.status === 'string') {
              setStmOta({
                status: p.status,
                progress: typeof p.progress === 'number' ? p.progress : undefined,
                message: typeof p.message === 'string' ? p.message : undefined,
              });
            }
          } catch {
            // Invalid STM OTA status JSON
          }
          return;
        }

        // Handle OTA status messages
        if (topic.endsWith('/ota/status')) {
          try {
            const otaPayload = JSON.parse(cleanedStr);
            const newOtaStatus: OtaStatus = {
              status: otaPayload.status,
              progress: otaPayload.progress,
              message: otaPayload.message,
              timestamp: new Date().toISOString(),
            };
            setOtaStatus(newOtaStatus);
            setOtaNotice(null);
            if (otaTimeoutRef.current) {
              clearTimeout(otaTimeoutRef.current);
              otaTimeoutRef.current = null;
            }

            // If update completed or failed, stop showing updating state
            if (
              otaPayload.status === 'success' ||
              otaPayload.status === 'failed'
            ) {
              setIsUpdatingFirmware(false);
              // Refresh device details to get new firmware version
              if (otaPayload.status === 'success') {
                setTimeout(() => {
                  window.location.reload();
                }, 2000);
              }
            }
          } catch {
            // Invalid OTA status JSON
          }
          return;
        }

        let payload: any = null;
        let parsedValue: any = null;
        let value = cleanedStr;
        let totalACapacity = 0;
        let totalA2Capacity = 0;

        // Try to parse the message as JSON
        try {
          payload = JSON.parse(cleanedStr);
          value = payload.value || cleanedStr;
          totalACapacity = parseFloat(payload.totalACapacity) || 0;
          totalA2Capacity = parseFloat(payload.totalA2Capacity) || 0;

          // Try to parse the value field if it's a JSON string
          if (payload.value && typeof payload.value === 'string') {
            try {
              const cleanedValue = payload.value.replace(
                /[\x00-\x1F\x7F]/g,
                '',
              );
              parsedValue = JSON.parse(cleanedValue);
            } catch {
              // Value is not JSON, keep as string
            }
          }
        } catch {
          // Message is not JSON, use raw string
        }

        const realtimeEntry: RealtimeData = {
          userId: userId!,
          deviceId: deviceId!,
          data: {
            value,
            parsedValue,
            totalACapacity,
            totalA2Capacity,
          },
          timestamp: new Date().toISOString(),
        };

        setRealtimeData(realtimeEntry);
        setRealtimeHistory((prev) => {
          const newHistory = [realtimeEntry, ...prev].slice(0, 10000); // Keep last 10000 messages
          return newHistory;
        });
      } catch (err) {
        console.error('Error processing MQTT message:', err);
      }
    });

    return () => {
      if (client) {
        const dataTopic = `inverter/${userId}/${deviceId}/data`;
        const otaTopic = `inverter/${userId}/${deviceId}/ota/status`;
        client.unsubscribe(dataTopic);
        client.unsubscribe(otaTopic);
        client.unsubscribe(`inverter/${userId}/${deviceId}/stm/ota/status`);
        client.end();
      }
    };
  }, [userId, deviceId, mqttAccount]);

  const handleFirmwareUpdate = async () => {
    if (!data?.device?._id) return;

    const confirmed = window.confirm(
      `Are you sure you want to trigger firmware update for ${data.device.deviceName || deviceId}?\n\nThis will send an MQTT message to the device to start the update process.`,
    );

    if (!confirmed) return;

    // Stays "updating" until the device reports success/failed on ota/status
    // (see the MQTT handler above) or doesn't answer at all.
    setIsUpdatingFirmware(true);
    setOtaStatus(null);
    setOtaNotice(null);
    try {
      const res = await triggerFirmwareUpdate(data.device._id);
      const target = (res.data as { targetVersion?: string })?.targetVersion;
      setOtaNotice({
        ok: true,
        text: `Update command sent${target ? ` (target ${target})` : ''}, waiting for the device...`,
      });
      if (otaTimeoutRef.current) clearTimeout(otaTimeoutRef.current);
      otaTimeoutRef.current = setTimeout(() => {
        otaTimeoutRef.current = null;
        setIsUpdatingFirmware(false);
        setOtaNotice({
          ok: false,
          text: 'No answer from the device within 45 s (offline, or old firmware still busy).',
        });
      }, 45000);
    } catch (err: any) {
      console.error('Failed to trigger firmware update', err);
      setIsUpdatingFirmware(false);
      setOtaNotice({
        ok: false,
        text: err.response?.data?.message || 'Failed to trigger firmware update',
      });
    }
  };

  // Don't leave the timeout running after leaving the page.
  useEffect(
    () => () => {
      if (otaTimeoutRef.current) clearTimeout(otaTimeoutRef.current);
    },
    [],
  );

  const handleRestart = async () => {
    if (!data?.device?._id) return;

    const confirmed = window.confirm(
      `Restart ${data.device.deviceName || deviceId}?\n\nThe ESP32 will reboot and be offline for about 30 seconds. Settings and schedules are kept.`,
    );
    if (!confirmed) return;

    setIsRestarting(true);
    try {
      await restartDevice(data.device._id);
      alert(
        isConnected
          ? 'Restart command sent. The device will reboot in a few seconds.'
          : 'Restart command sent. Note: live MQTT is offline, so the device may not be reachable.',
      );
    } catch (err: any) {
      console.error('Failed to restart device', err);
      alert(err.response?.data?.message || 'Failed to send restart command');
    } finally {
      setIsRestarting(false);
    }
  };

  if (isLoading) {
    return <div className="loading">Loading device details...</div>;
  }

  if (error) {
    return <div className="error-state">{error}</div>;
  }

  const renderJsonValue = (value: any, title: string) => {
    if (!value) return <p className="no-data">No {title} available</p>;

    return <pre className="json-viewer">{JSON.stringify(value, null, 2)}</pre>;
  };

  return (
    <div className="page device-detail-page">
      <DeviceHeader
        kind="inverter"
        deviceId={deviceId ?? ''}
        name={data?.device?.deviceName}
        live={isConnected}
        sub={
          <>
            {(data?.owner?.email || data?.owner?.phoneNumber) && (
              <>
                {data?.owner?.email || data?.owner?.phoneNumber}
                {data?.owner?.displayName && <> ({data.owner.displayName})</>}
                {' · '}
              </>
            )}
            <span className="monospace">{userId}</span>
          </>
        }
        actions={
          data?.device && (
            <>
              <button
                className="btn btn-danger"
                onClick={handleRestart}
                disabled={isRestarting}
                title="Khởi động lại ESP32 qua MQTT"
              >
                {isRestarting ? <Loader2 size={16} className="spin" /> : <RotateCcw size={16} />}
                {isRestarting ? 'Đang gửi…' : 'Khởi động lại ESP32'}
              </button>
              <button
                className="btn btn-primary"
                onClick={handleFirmwareUpdate}
                disabled={isUpdatingFirmware}
                title="Gửi lệnh cập nhật firmware qua MQTT"
              >
                {isUpdatingFirmware ? <Loader2 size={16} className="spin" /> : <Download size={16} />}
                {isUpdatingFirmware ? 'Đang cập nhật…' : 'Cập nhật firmware'}
              </button>
            </>
          )
        }
      />

      {data?.device && (() => {
        // Khung hoà lưới là chuỗi '$..#..#gridPower#vBat#gridTiePower#nhiệt#ngắt áp#giới hạn'
        // (giống parseLive ở backend): [2] lưới (+ lấy / − đẩy), [4] công suất phát (xả pin).
        const raw = realtimeData?.data?.value ?? data?.data?.value ?? '';
        const parts = typeof raw === 'string' ? raw.replace(/\$/g, '').split('#') : [];
        const at = (i: number) => {
          const v = parseFloat(parts[i]);
          return parts.length >= 8 && Number.isFinite(v) ? v : NaN;
        };
        const g = at(2);
        const vbat = at(3);
        const e = at(4);
        const temp = at(5);
        const cut = at(6);
        const limit = at(7);
        const w = (v: number) => (Number.isFinite(v) ? `${Math.round(v).toLocaleString('vi-VN')} W` : '—');
        const f1 = (v: number, unit: string) => (Number.isFinite(v) ? `${v.toLocaleString('vi-VN', { maximumFractionDigits: 1 })} ${unit}` : '—');
        return (
          <EnergyFlowCard
            sub={
              isConnected && realtimeData
                ? `Trực tiếp · ${new Date(realtimeData.timestamp).toLocaleTimeString('vi-VN')}`
                : data?.data?.updatedAt
                  ? `Dữ liệu lưu · ${new Date(data.data.updatedAt).toLocaleString('vi-VN')}`
                  : 'Chưa có dữ liệu'
            }
            live={isConnected && !!realtimeData}
            nodes={[
              { slot: 'L', tone: 'battery', label: 'Pin xả (ước tính)', value: Number.isFinite(e) ? w(e / 0.94) : '—' },
              { slot: 'R1', tone: 'home', label: 'Nhà dùng (ước tính)', value: Number.isFinite(e) && Number.isFinite(g) ? w(Math.max(0, g + e)) : '—' },
              {
                slot: 'R2',
                tone: 'grid',
                label: !Number.isFinite(g) || Math.abs(g) < 30 ? 'Lưới' : g > 0 ? 'Lấy lưới' : 'Đẩy lưới',
                value: Number.isFinite(g) ? w(Math.abs(g)) : '—',
              },
            ]}
            links={[
              // Pin → biến tần → nhà: chỉ một chiều (máy hoà lưới không sạc pin).
              { from: 'L', to: 'HUB', tone: 'battery', dir: dirOf(e) === 'fwd' ? 'fwd' : 'idle' },
              { from: 'HUB', to: 'R1', tone: 'home', dir: dirOf(e) === 'fwd' ? 'fwd' : 'idle' },
              // Lưới nối với nhà: + lấy (lưới → nhà), − đẩy (nhà → lưới).
              { from: 'R2', to: 'R1', tone: 'grid', dir: dirOf(g) },
            ]}
            hubValue={Number.isFinite(e) ? w(e) : '—'}
            hubLabel="Biến tần phát"
            footer={
              <div className="ef-stats">
                <div><small>Áp pin</small><b>{f1(vbat, 'V')}</b></div>
                <div><small>Nhiệt độ</small><b>{f1(temp, '°C')}</b></div>
                <div><small>Ngắt xả ở</small><b>{f1(cut, 'V')}</b></div>
                <div><small>Giới hạn công suất</small><b>{w(limit)}</b></div>
              </div>
            }
          />
        );
      })()}

      {/* Device Info Card */}
      {data?.device && (
        <div className="info-card">
          <div className="info-item">
            <Cpu size={18} />
            <div>
              <label>Mã máy</label>
              <span className="monospace">{data.device.deviceId}</span>
            </div>
          </div>
          <div className="info-item">
            <Activity size={18} />
            <div>
              <label>Firmware</label>
              <span>{data.device.firmwareVersion}</span>
            </div>

          </div>
          {/* OTA Progress Display */}
          {otaNotice && (
            <div className="info-item" style={{ gridColumn: '1 / -1' }}>
              <span style={{ color: otaNotice.ok ? '#2563eb' : '#dc2626' }}>
                {otaNotice.text}
              </span>
            </div>
          )}
          {otaStatus && (
            <div
              className="info-item ota-progress-container"
              style={{ gridColumn: '1 / -1' }}
            >
              <div className="ota-progress">
                <div className="ota-progress-header">
                  <span className="ota-status">
                    {OTA_LABEL[otaStatus.status] ?? otaStatus.status}
                    {otaStatus.status === 'failed' &&
                      `: ${otaStatus.message || 'Unknown error'}`}
                  </span>
                  <span className="ota-percentage">
                    {otaStatus.status === 'success' ? 100 : (otaStatus.progress ?? 0)}%
                  </span>
                </div>
                <div className="ota-progress-bar">
                  <div
                    className={`ota-progress-fill ${otaStatus.status === 'failed' ? 'error' : otaStatus.status === 'success' ? 'success' : ''}`}
                    style={{
                      width: `${otaStatus.status === 'success' ? 100 : (otaStatus.progress ?? 0)}%`,
                    }}
                  />
                </div>
              </div>
            </div>
          )}
          <div className="info-item">
            <Database size={18} />
            <div>
              <label>Tổng A</label>
              <span>
                {formatNumber(
                  realtimeData?.data?.totalACapacity ??
                    data.data?.totalACapacity,
                )}
              </span>
            </div>
          </div>
          <div className="info-item">
            <Database size={18} />
            <div>
              <label>Tổng A2</label>
              <span>
                {formatNumber(
                  realtimeData?.data?.totalA2Capacity ??
                    data.data?.totalA2Capacity,
                )}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* STM32 power board firmware */}
      {data?.device && <StmFirmwareCard deviceId={data.device._id} live={stmOta} />}
      {data?.device && <GridTieCard deviceId={data.device._id} />}
      {data?.device && <RunSourceCard deviceId={data.device._id} />}
      {data?.device && <StmProtocolCard deviceId={data.device._id} />}

      {/* Tabs */}
      <div className="tabs">
        <button
          className={`tab ${activeTab === 'realtime' ? 'active' : ''}`}
          onClick={() => setActiveTab('realtime')}
        >
          <Radio size={18} />
          Trực tiếp
          {isConnected && <span className="live-dot" />}
        </button>
        <button
          className={`tab ${activeTab === 'data' ? 'active' : ''}`}
          onClick={() => setActiveTab('data')}
        >
          <Database size={18} />
          Dữ liệu lưu
        </button>
        <button
          className={`tab ${activeTab === 'settings' ? 'active' : ''}`}
          onClick={() => setActiveTab('settings')}
        >
          <Settings size={18} />
          Cài đặt
        </button>
        <button
          className={`tab ${activeTab === 'schedule' ? 'active' : ''}`}
          onClick={() => setActiveTab('schedule')}
        >
          <Calendar size={18} />
          Lịch
        </button>
        <button
          className={`tab ${activeTab === 'totals' ? 'active' : ''}`}
          onClick={() => setActiveTab('totals')}
        >
          <Activity size={18} />
          Theo ngày
        </button>
        <button
          className={`tab ${activeTab === 'uart' ? 'active' : ''}`}
          onClick={() => setActiveTab('uart')}
        >
          <Terminal size={18} />
          UART Debug
        </button>
        <button
          className={`tab ${activeTab === 'health' ? 'active' : ''}`}
          onClick={() => setActiveTab('health')}
        >
          <HeartPulse size={18} />
          Sức khoẻ
        </button>
        <button
          className={`tab ${activeTab === 'activity' ? 'active' : ''}`}
          onClick={() => setActiveTab('activity')}
        >
          <History size={18} />
          Lịch sử
        </button>
      </div>

      {/* Tab Content */}
      <div className="tab-content">
        {activeTab === 'realtime' && (
          <div className="content-section">
            <div className="realtime-header">
              <h3>Dữ liệu MQTT trực tiếp</h3>
              <span
                className={`status-indicator ${isConnected ? 'connected' : 'disconnected'}`}
              >
                {isConnected ? 'Đã kết nối' : 'Chưa kết nối'}
              </span>
            </div>

            {!isConnected && (
              <div className="connection-warning">
                <WifiOff size={24} />
                <p>
                  Chưa kết nối MQTT broker. Kiểm tra cấu hình WebSocket của broker (cổng 9001).
                </p>
              </div>
            )}

            {realtimeHistory.length > 0 && (
              <div className="realtime-messages">
                <h4>Messages ({realtimeHistory.length})</h4>
                <VirtualList
                  items={realtimeHistory}
                  itemHeight={180}
                  height={600}
                  renderItem={(item, index) => (
                    <div
                      className={`message-item ${index === 0 ? 'newest' : ''}`}
                    >
                      <div className="message-header">
                        <span className="message-time">
                          {new Date(item.timestamp).toLocaleString()}
                        </span>
                        <span className="history-capacity">
                          A: {formatNumber(item.data.totalACapacity)} | A2:{' '}
                          {formatNumber(item.data.totalA2Capacity)}
                        </span>
                      </div>
                      {renderJsonValue(
                        item.data.parsedValue || item.data.value,
                        'message',
                      )}
                    </div>
                  )}
                />
              </div>
            )}

            {!realtimeData && isConnected && (
              <p className="no-data">Waiting for data from device...</p>
            )}
          </div>
        )}

        {activeTab === 'data' && (
          <div className="content-section">
            <h3>Stored Device Data</h3>
            {data?.data?.updatedAt && (
              <p className="last-updated">
                Last updated: {new Date(data.data.updatedAt).toLocaleString()}
              </p>
            )}
            {renderJsonValue(
              data?.data?.parsedValue || data?.data?.value,
              'data',
            )}
          </div>
        )}

        {activeTab === 'settings' && (
          <div className="content-section">
            <h3>Device Settings</h3>
            {data?.settings?.updatedAt && (
              <p className="last-updated">
                Last updated:{' '}
                {new Date(data.settings.updatedAt).toLocaleString()}
              </p>
            )}
            {renderJsonValue(
              data?.settings?.parsedValue || data?.settings?.value,
              'settings',
            )}
          </div>
        )}

        {activeTab === 'schedule' && (
          <div className="content-section">
            <h3>Device Schedule</h3>
            {data?.schedule?.updatedAt && (
              <p className="last-updated">
                Last updated:{' '}
                {new Date(data.schedule.updatedAt).toLocaleString()}
              </p>
            )}
            {renderJsonValue(
              data?.schedule?.parsedSchedule || data?.schedule?.schedule,
              'schedule',
            )}
          </div>
        )}

        {/* Kept mounted (hidden) so lines keep arriving on other tabs. */}
        {data?.device?._id && userId && deviceId && (
          <div style={{ display: activeTab === 'uart' ? 'block' : 'none' }}>
            <UartDebugPanel
              deviceDbId={data.device._id}
              userId={userId}
              deviceId={deviceId}
              client={mqttClientRef.current}
              isConnected={isConnected}
            />
          </div>
        )}

        {activeTab === 'health' && userId && deviceId && (
          <DeviceHealthPanel userId={userId} deviceId={deviceId} />
        )}

        {activeTab === 'activity' && userId && deviceId && (
          <ActivityPanel userId={userId} deviceId={deviceId} />
        )}

        {activeTab === 'totals' && (
          <div className="content-section">
            <h3>Tổng theo ngày (30 ngày gần nhất)</h3>
            {data?.dailyTotals && data.dailyTotals.length > 0 ? (
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Total A</th>
                    <th>Total A2</th>
                  </tr>
                </thead>
                <tbody>
                  {data.dailyTotals.map((day, index) => (
                    <tr key={index}>
                      <td>{new Date(day.date).toLocaleDateString()}</td>
                      <td>{formatNumber(day.totalA)}</td>
                      <td>{formatNumber(day.totalA2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="no-data">No daily totals available</p>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default DeviceDetail;
