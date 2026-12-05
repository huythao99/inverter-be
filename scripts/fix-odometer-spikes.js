#!/usr/bin/env node
/**
 * Sản lượng ngày bị "ảo" do khung UART hỏng (một chữ số sai làm công tơ nhảy
 * lên rồi về, vd 53.20 -> 54.00 -> 53.21 kWh): năng lượng đếm từng khung
 * (energyA / energyA2) cộng cả cú nhảy. Ngày nào energy lớn hơn hẳn công thức
 * odometer (cuối ngày - cuối ngày trước, có xử lý tụt công tơ) thì đánh dấu
 * energyGap = true: phần đọc tính lại bằng công thức, không xoá số liệu gốc.
 *
 *   node scripts/fix-odometer-spikes.js GTIControl1319 [ngày=60]        # chỉ xem
 *   node scripts/fix-odometer-spikes.js GTIControl1319 60 --apply       # ghi
 *   node scripts/fix-odometer-spikes.js --all 60 [--apply]              # mọi máy odometer
 *
 * Đọc MONGODB_URI / MONGODB_USERNAME / MONGODB_PASSWORD / MONGODB_DATABASE từ .env.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const VN = 7 * 3600 * 1000;
const DROP = 0.05; // kWh: smaller decreases are frames out of order
const day = (d) => new Date(new Date(d).getTime() + VN).toISOString().slice(0, 10);
const ok = (x) => x !== null && x !== undefined && isFinite(x);
const tooBig = (energy, formula) => energy > formula + Math.max(0.3, formula * 0.15);

/** Formula energy of each day for one counter (like utils/odometer.ts). */
function formula(days, key, rollback) {
  let prev = null;
  return days.map((r, i) => {
    const end = ok(r['last' + key]) ? r['last' + key] : r['total' + key];
    const start = r['odoStart' + key];
    let v;
    if (prev === null) v = ok(start) ? Math.max(end - start, 0) : 0;
    else if (prev - end > DROP) v = end; // reset to 0 before / during the day
    else {
      v = Math.max(end - prev, 0);
      if (rollback[i] && ok(start) && end >= start) v = Math.max(v, end - start);
    }
    prev = end;
    return v;
  });
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const all = args.includes('--all');
  const rest = args.filter((a) => !a.startsWith('--'));
  const id = all ? null : rest[0];
  const nDays = Number(all ? rest[0] : rest[1]) || 60;
  if (!all && !id) throw new Error('Cách dùng: node scripts/fix-odometer-spikes.js <deviceId>|--all [ngày] [--apply]');
  const client = new MongoClient(process.env.MONGODB_URI, {
    auth: process.env.MONGODB_USERNAME
      ? { username: process.env.MONGODB_USERNAME, password: process.env.MONGODB_PASSWORD }
      : undefined,
  });
  await client.connect();
  const db = client.db(process.env.MONGODB_DATABASE || undefined);
  const col = db.collection('dailytotals');
  try {
    const since = new Date(Date.now() - (nDays + 1) * 86400000);
    const pairs = await col
      .aggregate([
        { $match: { autoCalculate: true, deletedAt: null, date: { $gte: since }, ...(id ? { deviceId: id } : {}) } },
        { $group: { _id: { u: '$userId', d: '$deviceId' } } },
      ])
      .toArray();
    let marked = 0;
    for (const { _id } of pairs) {
      const recs = await col
        .find({ userId: _id.u, deviceId: _id.d, autoCalculate: true, deletedAt: null, date: { $gte: since } })
        .sort({ date: 1 })
        .toArray();
      // One record per GMT+7 day is the norm (unique index on date).
      const rollback = recs.map((r, i) => {
        if (i === 0) return false;
        const p = recs[i - 1];
        const endA = ok(p.lastA) ? p.lastA : p.totalA;
        const endA2 = ok(p.lastA2) ? p.lastA2 : p.totalA2;
        return ok(r.odoStartA) && ok(r.odoStartA2) && endA - r.odoStartA > DROP && endA2 - r.odoStartA2 > DROP;
      });
      const fA = formula(recs, 'A', rollback);
      const fA2 = formula(recs, 'A2', rollback);
      const bad = [];
      recs.forEach((r, i) => {
        if (i === 0 || r.energyGap || !ok(r.energyA) || !ok(r.energyA2)) return;
        if (tooBig(r.energyA, fA[i]) || tooBig(r.energyA2, fA2[i])) bad.push(i);
      });
      if (!bad.length) continue;
      console.log(`\n== ${_id.d} (${_id.u})`);
      for (const i of bad) {
        const r = recs[i];
        console.log(
          `${day(r.date)}  A: ${r.energyA.toFixed(2)} -> ${fA[i].toFixed(2)}   A2: ${r.energyA2.toFixed(2)} -> ${fA2[i].toFixed(2)}`,
        );
      }
      marked += bad.length;
      if (apply) {
        await col.updateMany({ _id: { $in: bad.map((i) => recs[i]._id) } }, { $set: { energyGap: true } });
      }
    }
    console.log(
      `\n${marked} ngày ${apply ? 'đã đánh dấu energyGap (đọc theo công thức odometer)' : 'sẽ được sửa — chạy lại với --apply để ghi'}.`,
    );
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
