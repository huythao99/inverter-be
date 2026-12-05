#!/usr/bin/env node
/**
 * CHỈ ĐỌC. Sản lượng theo ngày của một máy hòa lưới (odometer) bị "ảo".
 *
 *   node scripts/check-daily.js GTIControl1319 [số ngày, mặc định 20]
 *
 * In ra từng ngày (giờ VN) trong dailytotals: số odometer lớn nhất / nhỏ nhất /
 * cuối ngày, năng lượng đếm từng khung (energyA, energyA2, energyGap), và
 * năng lượng tính lại bằng công thức odometer (cuối ngày - cuối ngày trước),
 * cùng khung dữ liệu mới nhất và log lỗi ESP. Đánh dấu ngày bất thường.
 * Đọc MONGODB_URI / MONGODB_USERNAME / MONGODB_PASSWORD / MONGODB_DATABASE từ .env.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const VN = 7 * 3600 * 1000;
const day = (d) => new Date(new Date(d).getTime() + VN).toISOString().slice(0, 10);
const f = (x, n = 2) => (x === null || x === undefined || !isFinite(x) ? '-' : Number(x).toFixed(n));

async function main() {
  const id = process.argv[2];
  const nDays = Number(process.argv[3]) || 20;
  if (!id) throw new Error('Cách dùng: node scripts/check-daily.js <deviceId> [ngày]');
  const client = new MongoClient(process.env.MONGODB_URI, {
    auth: process.env.MONGODB_USERNAME
      ? { username: process.env.MONGODB_USERNAME, password: process.env.MONGODB_PASSWORD }
      : undefined,
  });
  await client.connect();
  const db = client.db(process.env.MONGODB_DATABASE || undefined);
  try {
    const dev = await db.collection('devices').findOne(
      { deviceId: id },
      { projection: { userId: 1, kind: 1, firmwareVersion: 1, stmFwVersion: 1, autoCalculate: 1, capacity: 1 } },
    );
    console.log('\n== Thiết bị');
    console.log(JSON.stringify(dev, null, 1));
    if (!dev) return;

    const since = new Date(Date.now() - (nDays + 1) * 86400000);
    const recs = await db
      .collection('dailytotals')
      .find({ userId: dev.userId, deviceId: id, date: { $gte: since }, deletedAt: null })
      .sort({ date: 1 })
      .toArray();
    console.log(`\n== dailytotals ${nDays} ngày (${recs.length} bản ghi), kWh`);
    console.log(
      'ngày        auto | maxA      startA    lastA     | maxA2     startA2   lastA2    | eA       eA2      gap | odoA     odoA2   | totalA(cũ) totalA2(cũ)',
    );
    let prevA = null;
    let prevA2 = null;
    const odd = [];
    for (const r of recs) {
      const auto = !!r.autoCalculate;
      let odoA = null;
      let odoA2 = null;
      if (auto) {
        const endA = isFinite(r.lastA) ? r.lastA : r.totalA;
        const endA2 = isFinite(r.lastA2) ? r.lastA2 : r.totalA2;
        if (prevA !== null) {
          odoA = endA >= prevA ? endA - prevA : endA;
          odoA2 = endA2 >= prevA2 ? endA2 - prevA2 : endA2;
        }
        prevA = endA;
        prevA2 = endA2;
      }
      const eA = r.energyA;
      const eA2 = r.energyA2;
      const flags = [];
      if (auto && isFinite(eA) && odoA !== null && Math.abs(eA - odoA) > Math.max(1, odoA * 0.2)) flags.push('eA≠odo');
      if (auto && isFinite(r.odoStartA) && isFinite(r.totalA) && r.totalA - r.odoStartA > 60) flags.push('max-start>60kWh');
      if (auto && isFinite(eA) && eA > 60) flags.push('eA>60kWh');
      if (r.energyGap) flags.push('gap');
      if (flags.length) odd.push(`${day(r.date)}: ${flags.join(', ')}`);
      console.log(
        [
          day(r.date),
          auto ? ' Y  ' : ' N  ',
          '|',
          f(r.totalA).padEnd(9),
          f(r.odoStartA).padEnd(9),
          f(r.lastA).padEnd(9),
          '|',
          f(r.totalA2).padEnd(9),
          f(r.odoStartA2).padEnd(9),
          f(r.lastA2).padEnd(9),
          '|',
          f(eA).padEnd(8),
          f(eA2).padEnd(8),
          r.energyGap ? 'Y  ' : '-  ',
          '|',
          f(odoA).padEnd(8),
          f(odoA2).padEnd(7),
          '|',
          auto ? '' : `${f(r.totalA)} ${f(r.totalA2)}`,
          flags.length ? '  <== ' + flags.join(', ') : '',
        ].join(' '),
      );
    }

    const data = await db
      .collection('inverterdatas')
      .findOne({ userId: dev.userId, deviceId: id }, { projection: { value: 1, updatedAt: 1 } });
    console.log('\n== Khung mới nhất');
    if (data) {
      const p = String(data.value ?? '').split('#');
      console.log(`${new Date(data.updatedAt).toISOString()}  ${p.length} trường  ${data.value}`);
    }

    const logs = await db
      .collection('tracklogerrors')
      .find({ deviceId: id }, { projection: { errorCode: 1, errorMessage: 1, createdAt: 1 } })
      .sort({ createdAt: -1 })
      .limit(15)
      .toArray();
    console.log(`\n== Log ESP gần đây (${logs.length})`);
    for (const l of logs) console.log(`${new Date(l.createdAt).toISOString()}  ${l.errorCode}  ${l.errorMessage ?? ''}`);

    console.log('\n== Ngày bất thường');
    console.log(odd.length ? odd.join('\n') : '(không có)');
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
