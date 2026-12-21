import React from 'react';

// Sơ đồ năng lượng trực tiếp. Mỗi loại máy tự khai báo các nút (theo ô vị trí)
// và các đường nối kèm hướng dòng điện, nên sơ đồ vẽ đúng cách đấu nối thật:
//   hoà lưới: Pin → Biến tần → Nhà ↔ Lưới
//   hybrid:   Pin ↔ Biến tần ↔ Lưới, Biến tần → Tải
// Chấm chạy theo hướng dòng điện, đứng yên khi ~0 W hoặc không có dữ liệu trực tiếp.

export type FlowTone = 'solar' | 'battery' | 'grid' | 'home';
/** Ô vị trí: trái (L), phải giữa (R), phải trên (R1), phải dưới (R2), lõi (HUB). */
export type FlowSlot = 'L' | 'R' | 'R1' | 'R2' | 'HUB';
/** fwd = điện chạy from → to; rev = to → from; idle = không có dòng. */
export type FlowDir = 'fwd' | 'rev' | 'idle';

export interface FlowNode {
  slot: Exclude<FlowSlot, 'HUB'>;
  tone: FlowTone;
  label: string;
  value: string;
}
export interface FlowLink {
  from: FlowSlot;
  to: FlowSlot;
  tone: FlowTone;
  dir: FlowDir;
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

const NodeView: React.FC<{ n: FlowNode }> = ({ n }) => (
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
  nodes: FlowNode[];
  links: FlowLink[];
  hubValue: string;
  hubLabel: string;
  /** Dữ liệu trực tiếp: chấm chạy. Dữ liệu lưu: đường có màu nhưng đứng yên. */
  live: boolean;
  footer?: React.ReactNode;
  note?: React.ReactNode;
}> = ({ title = 'Năng lượng trực tiếp', sub, right, nodes, links, hubValue, hubLabel, live, footer, note }) => {
  const compact = useCompact();
  const { W, H, HUB_R, ICON, NODE_W, NODE_H } = compact ? SIZES.compact : SIZES.normal;
  const has = (s: FlowSlot) => nodes.some((n) => n.slot === s);
  const rightTwo = has('R1') || has('R2');

  // Tâm biểu tượng của từng ô.
  const cx = { L: NODE_W / 2, R: W - NODE_W / 2, R1: W - NODE_W / 2, R2: W - NODE_W / 2, HUB: W / 2 };
  const cy = {
    L: (H - NODE_H) / 2 + ICON / 2,
    R: (H - NODE_H) / 2 + ICON / 2,
    R1: ICON / 2,
    R2: H - NODE_H + ICON / 2,
    HUB: H / 2,
  };
  const r = (s: FlowSlot) => (s === 'HUB' ? HUB_R : ICON / 2);

  // Đường từ mép ô a tới mép ô b: ngang thì cong chữ S, dọc (R1 ↔ R2) thì thẳng.
  const pathOf = (a: FlowSlot, b: FlowSlot) => {
    const vertical = Math.abs(cx[a] - cx[b]) < 1;
    if (vertical) {
      const down = cy[b] > cy[a];
      // Bỏ qua phần chữ dưới biểu tượng trên để đường không đè lên số.
      const y1 = cy[a] + (down ? NODE_H - ICON / 2 + 2 : -r(a));
      const y2 = cy[b] + (down ? -r(b) : NODE_H - ICON / 2 + 2);
      return `M${cx[a]} ${y1} L${cx[b]} ${y2}`;
    }
    const sx = cx[b] > cx[a] ? 1 : -1;
    const x1 = cx[a] + sx * r(a);
    const x2 = cx[b] - sx * r(b);
    const mx = (x1 + x2) / 2;
    return `M${x1} ${cy[a]} C ${mx} ${cy[a]}, ${mx} ${cy[b]}, ${x2} ${cy[b]}`;
  };

  const slotNodes = (slots: FlowSlot[]) => nodes.filter((n) => slots.includes(n.slot));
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
            {links.map((l, i) => (
              <path
                key={i}
                d={pathOf(l.from, l.to)}
                fill="none"
                stroke={l.dir === 'idle' ? '#D5DAE1' : LINE[l.tone]}
                strokeWidth={3}
                strokeLinecap="round"
                strokeDasharray="2 8"
                className={live && l.dir !== 'idle' ? `ef-dots ${l.dir === 'rev' ? 'rev' : ''}` : ''}
              />
            ))}
          </svg>
          <div className="ef-col">{slotNodes(['L']).map((n) => <NodeView key={n.slot} n={n} />)}</div>
          <div className={`ef-hub ${live ? 'live' : ''}`}>
            <b>{hubValue}</b>
            <small>{hubLabel}</small>
          </div>
          <div className={`ef-col ${rightTwo ? 'two' : ''}`}>
            {slotNodes(rightTwo ? ['R1', 'R2'] : ['R']).map((n) => (
              <NodeView key={n.slot} n={n} />
            ))}
          </div>
        </div>
      </div>
      {note && <p className="ef-note">{note}</p>}
      {footer}
    </section>
  );
};

export default EnergyFlowCard;

/** Hướng theo dấu công suất, coi |p| < ngưỡng là không có dòng (nhiễu đo). */
export const dirOf = (p: number, threshold = 30): FlowDir =>
  !Number.isFinite(p) || Math.abs(p) < threshold ? 'idle' : p > 0 ? 'fwd' : 'rev';
