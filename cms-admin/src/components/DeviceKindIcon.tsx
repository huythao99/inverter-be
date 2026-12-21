import React from 'react';

// Biểu tượng loại thiết bị theo chức năng (giống app và web):
// hoà lưới = hộp biến tần + sóng sin, hybrid = hộp + mũi tên hai chiều,
// bộ sạc = pin + tia sét.
export type DeviceKind = 'inverter' | 'hybrid' | 'charger';

const PATHS: Record<DeviceKind, React.ReactNode> = {
  inverter: (
    <>
      <rect x="4" y="3" width="16" height="18" rx="3" />
      <path d="M7 12.5c1.2-2.4 2.4-2.4 3.5 0s2.3 2.4 3.5 0 2.3-2.4 3 0" />
      <path d="M8 7h8" />
    </>
  ),
  hybrid: (
    <>
      <rect x="4" y="3" width="16" height="18" rx="3" />
      <path d="M9.5 16V8M7.5 10l2-2 2 2M14.5 8v8M12.5 14l2 2 2-2" />
    </>
  ),
  charger: (
    <>
      <rect x="2" y="7" width="17" height="10" rx="2.5" />
      <path d="M21.5 10.5v3" />
      <path d="m11.5 9-2.5 3.5h3l-2.5 3.5" />
    </>
  ),
};

const DeviceKindIcon: React.FC<{ kind: DeviceKind; size?: number }> = ({ kind, size = 20 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.8}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {PATHS[kind]}
  </svg>
);

export default DeviceKindIcon;
