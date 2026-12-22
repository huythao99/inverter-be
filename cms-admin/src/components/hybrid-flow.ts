// Luồng năng lượng của hybrid từ $TLM, cùng luật với app (HybridFlow.fromTlm)
// và web (services/hybrid/frame.ts).

/** Relay lưới đang mở, máy tự phát. */
const ISLAND_IST = ['OFFGRID', 'SYNC', 'CLOSING'];

/**
 * Áp lưới dưới mức này là không có điện lưới, số W đo được chỉ là nhiễu. Mốc
 * của app, giao thức không có. GRID=0 một mình chưa đủ để nói mất lưới: nó chỉ
 * là áp / tần số ngoài khoảng cho phép hoà.
 */
const LOST_V = 50;

const n = (v?: string) => (v === undefined || v === '' ? NaN : Number(v));

export interface HybridFlow {
  pinv: number; // + xả pin / − sạc pin
  pgrid: number; // + lấy lưới / − đẩy lưới (0 khi không có lưới)
  load: number; // ≥ 0, NaN khi chưa có số liệu
  /** Công suất lưới đi qua biến tần (0 khi chạy độc lập). */
  gridThrough: number;
  /** Nhãn riêng khi không có lưới / lưới ngoài khoảng hoà. */
  gridNote?: string;
}

/**
 * Giao thức mục 11: Nhà = PINV + PGRID (chỉ đúng khi CT lắp ngay sau công tơ);
 * chạy độc lập thì Nhà = PINV.
 */
export function hybridFlow(t: Record<string, string | undefined>): HybridFlow {
  const pinv = n(t.PINV);
  const raw = n(t.PGRID);
  const lost = t.GRID === '0' && !(n(t.VGRID) >= LOST_V);
  const island = ISLAND_IST.includes((t.IST ?? '').trim());
  const pgrid = lost && Number.isFinite(raw) ? 0 : raw;
  const gridThrough = island ? 0 : pgrid;
  return {
    pinv,
    pgrid,
    gridThrough,
    load: Math.max(0, pinv + gridThrough),
    gridNote: lost ? 'Không có lưới' : island && t.GRID === '0' ? 'Ngoài ngưỡng' : undefined,
  };
}
