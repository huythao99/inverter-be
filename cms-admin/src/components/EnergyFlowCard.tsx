import React from 'react';

// Sơ đồ năng lượng trực tiếp (theo thiết kế CMS mới): nút bên trái / phải nối
// về lõi biến tần bằng chuỗi chấm, chạy khi có dữ liệu trực tiếp.

export type FlowTone = 'solar' | 'battery' | 'grid' | 'home';

export interface FlowNode {
  tone: FlowTone;
  label: string;
  value: string;
}

const LINE: Record<FlowTone, string> = {
  solar: '#E8A317',
  battery: '#12B07C',
  grid: '#5F6BE0',
  home: '#EC7A4F',
};

const GLYPH: Record<FlowTone, React.ReactNode> = {
  solar: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  battery: (
    <>
      <rect x="2" y="7" width="17" height="10" rx="2.5" />
      <path d="M21.5 10.5v3M6 10v4M9.5 10v4M13 10v4" />
    </>
  ),
  grid: <path d="M8 21 12 3l4 18M9.5 14h5M10.5 9h3M6 7h12" />,
  home: (
    <>
      <path d="M3 11 12 4l9 7" />
      <path d="M5 10v10h14V10" />
      <path d="M10 20v-5h4v5" />
    </>
  ),
};

// Kích thước sơ đồ: thường và gọn (màn hẹp như điện thoại).
const SIZES = {
  normal: { W: 520, H: 260, HUB_R: 52, ICON: 56, NODE_W: 120, NODE_H: 96 },
  compact: { W: 300, H: 228, HUB_R: 40, ICON: 46, NODE_W: 84, NODE_H: 86 },
};

function useCompact() {
  const q = '(max-width: 560px)';
  const [c, setC] = React.useState(() => typeof window !== 'undefined' && window.matchMedia(q).matches);
  React.useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setC(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return c;
}

const Node: React.FC<{ n: FlowNode }> = ({ n }) => (
  <div className="ef-node">
    <span className={`ef-icon t-${n.tone}`}>
      <svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {GLYPH[n.tone]}
      </svg>
    </span>
    <b>{n.value}</b>
    <small>{n.label}</small>
  </div>
);

const EnergyFlowCard: React.FC<{
  title?: string;
  sub?: React.ReactNode;
  right?: React.ReactNode;
  left: FlowNode[];
  rightNodes: FlowNode[];
  hubValue: string;
  hubLabel: string;
  live: boolean;
  footer?: React.ReactNode;
}> = ({ title = 'Năng lượng trực tiếp', sub, right, left, rightNodes, hubValue, hubLabel, live, footer }) => {
  const compact = useCompact();
  const { W, H, HUB_R, ICON, NODE_W, NODE_H } = compact ? SIZES.compact : SIZES.normal;
  // Tâm biểu tượng của nút: 1 nút -> giữa cột; 2 nút -> trên / dưới.
  const iconY = (count: number) => (count === 1 ? [(H - NODE_H) / 2 + ICON / 2] : [ICON / 2, H - NODE_H + ICON / 2]);
  const curve = (x1: number, y1: number, x2: number, y2: number) =>
    `M${x1} ${y1} C ${(x1 + x2) / 2} ${y1}, ${(x1 + x2) / 2} ${y2}, ${x2} ${y2}`;
  const lx = NODE_W / 2 + ICON / 2;
  const rx = W - NODE_W / 2 - ICON / 2;
  const line = (key: string, d: string, tone: FlowTone) => (
    <path key={key} d={d} fill="none" stroke={live ? LINE[tone] : '#D5DAE1'} strokeWidth={3} strokeLinecap="round" strokeDasharray="2 8" className={live ? 'ef-dots' : ''} />
  );
  return (
    <section className="ov-card ef-card">
      <div className="ef-head">
        <div>
          <h3 className="ov-card-title">{title}</h3>
          {sub && <p className="ef-sub">{sub}</p>}
        </div>
        {right}
      </div>
      <div className={`ef-scroll ${compact ? 'compact' : ''}`}>
        <div className="ef-stage" style={{ width: W, height: H }}>
          <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="ef-links" aria-hidden="true">
            {left.map((n, i) => line(`l${i}`, curve(lx, iconY(left.length)[i], W / 2 - HUB_R, H / 2), n.tone))}
            {rightNodes.map((n, i) => line(`r${i}`, curve(W / 2 + HUB_R, H / 2, rx, iconY(rightNodes.length)[i]), n.tone))}
          </svg>
          <div className={`ef-col ${left.length > 1 ? 'two' : ''}`}>{left.map((n) => <Node key={n.label} n={n} />)}</div>
          <div className={`ef-hub ${live ? 'live' : ''}`}>
            <b>{hubValue}</b>
            <small>{hubLabel}</small>
          </div>
          <div className={`ef-col ${rightNodes.length > 1 ? 'two' : ''}`}>{rightNodes.map((n) => <Node key={n.label} n={n} />)}</div>
        </div>
      </div>
      {footer}
    </section>
  );
};

export default EnergyFlowCard;
