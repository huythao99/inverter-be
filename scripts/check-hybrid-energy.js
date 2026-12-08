#!/usr/bin/env node
/**
 * CHỈ ĐỌC. Điện năng theo ngày của một máy hybrid (Pin xả / Pin sạc / Lấy lưới
 * / Đẩy lưới) có hợp lý không.
 *
 *   node scripts/check-hybrid-energy.js 0029 [số ngày, mặc định 20]
 *
 * Mã máy: đủ (HybridControl0029) hoặc phần cuối (0029).
 * In ra: thiết bị, bản tin mới nhất ($TLM, $ETOT, $INFO), từng ngày trong
 * hybridenergies (kWh, công suất trung bình), so sánh tổng các ngày với
 * $ETOT, log ESP gần đây, và đánh dấu ngày bất thường.
 * Đọc MONGODB_URI / MONGODB_USERNAME / MONGODB_PASSWORD / MONGODB_DATABASE từ .env.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const VN = 7 * 3600 * 1000;
const vnDay = (d) => new Date(new Date(d).getTime() + VN).toISOString().slice(0, 10);
const vnTime = (d) => (d ? new Date(new Date(d).getTime() + VN).toISOString().replace('T', ' ').slice(0, 19) : '-');
const kwh = (wh) => (wh === null || wh === undefined || !isFinite(wh) ? '-' : (wh / 1000).toFixed(2));
const pad = (s, n) => String(s).padStart(n);

async function main() {
  const arg = process.argv[2];
  const nDays = Number(process.argv[3]) || 20;
  if (!arg) throw new Error('Cách dùng: node scripts/check-hybrid-energy.js <mã máy | 4 số cuối> [ngày]');
  const client = new MongoClient(process.env.MONGODB_URI, {
    auth: process.env.MONGODB_USERNAME
      ? { username: process.env.MONGODB_USERNAME, password: process.env.MONGODB_PASSWORD }
      : undefined,
  });
  await client.connect();
  const db = client.db(process.env.MONGODB_DATABASE || undefined);
  try {
    const esc = arg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const devs = await db
      .collection('devices')
      .find(
        { kind: 'hybrid', deviceId: { $regex: `${esc}$`, $options: 'i' } },
        { projection: { userId: 1, deviceId: 1, deviceName: 1, firmwareVersion: 1, stmFwVersion: 1, createdAt: 1 } },
      )
      .toArray();
    if (devs.length === 0) {
      console.log(`Không có máy hybrid nào có mã kết thúc bằng "${arg}"`);
      return;
    }
    if (devs.length > 1) {
      console.log(`Có ${devs.length} máy khớp "${arg}", ghi đủ mã:`);
      for (const d of devs) console.log(`  ${d.deviceId}  (${d.deviceName ?? ''})`);
      return;
    }
    const dev = devs[0];
    const { userId, deviceId } = dev;
    console.log('\n== Thiết bị');
    console.log(JSON.stringify({ ...dev, _id: undefined, userId: `${String(userId).slice(0, 6)}…` }, null, 1));

    const data = await db.collection('hybriddatas').findOne({ userId, deviceId });
    console.log('\n== Bản tin mới nhất');
    if (!data) {
      console.log('(chưa có)');
    } else {
      const t = new Proxy(data.tlm ?? {}, { get: (o, k) => o[k] ?? '-' });
      console.log(`lastSeen ${vnTime(data.lastSeenAt)}  status=${data.status ?? '-'}`);
      console.log(
        `$TLM  ${vnTime(data.tlmAt)}  ST=${t.ST} MODE=${t.MODE} IST=${t.IST} PINV=${t.PINV} W PGRID=${t.PGRID} W VBAT=${t.VBAT} UP=${t.UP}s`,
      );
      console.log(`      EDIS=${t.EDIS} ECHG=${t.ECHG} EIMP=${t.EIMP} EEXP=${t.EEXP} Wh (từ lúc STM32 bật)`);
      if (data.etot) {
        const e = data.etot;
        const m = data.etotMax ?? {};
        console.log(`$ETOT ${vnTime(data.etotAt)}  EDIS=${e.EDIS} ECHG=${e.ECHG} EIMP=${e.EIMP} EEXP=${e.EEXP} Wh`);
        console.log(`      lớn nhất đã thấy: EDIS=${m.EDIS} ECHG=${m.ECHG} EIMP=${m.EIMP} EEXP=${m.EEXP}`);
        const fresh = data.etotAt && Date.now() - new Date(data.etotAt).getTime() < 15 * 60000;
        console.log(`      nguồn thống kê hiện tại: ${fresh ? '$ETOT' : '$TLM (không có $ETOT trong 15 phút)'}`);
      } else {
        console.log('$ETOT (không có: STM32 cũ, thống kê đếm từ $TLM)');
      }
      if (data.info) console.log(`$INFO ${vnTime(data.infoAt)}  ${JSON.stringify(data.info)}`);
    }

    const from = vnDay(Date.now() - nDays * 86400000);
    const days = await db
      .collection('hybridenergies')
      .find({ userId, deviceId, day: { $gte: from } })
      .sort({ day: 1 })
      .toArray();
    const all = await db
      .collection('hybridenergies')
      .aggregate([
        { $match: { userId, deviceId } },
        {
          $group: {
            _id: null,
            n: { $sum: 1 },
            first: { $min: '$day' },
            edis: { $sum: '$edis' },
            echg: { $sum: '$echg' },
            eimp: { $sum: '$eimp' },
            eexp: { $sum: '$eexp' },
          },
        },
      ])
      .toArray();

    const today = vnDay(Date.now());
    const hoursToday = ((Date.now() + VN) % 86400000) / 3600000;
    const sorted = days.map((d) => d.edis).filter((v) => v > 0).sort((a, b) => a - b);
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;

    console.log(`\n== Từng ngày ${nDays} ngày gần đây (kWh, giờ VN)`);
    console.log('ngày        |  Pin xả  Pin sạc  Lấy lưới  Đẩy lưới | xả TB/giờ  | ghi chú');
    const odd = [];
    for (const d of days) {
      const hours = d.day === today ? Math.max(hoursToday, 0.1) : 24;
      const avgKw = d.edis / 1000 / hours;
      const notes = [];
      if (median > 0 && d.edis > 2 * median && d.edis - median > 2000) notes.push(`xả > 2× trung vị (${kwh(median)})`);
      if (avgKw > 3) notes.push('xả TB > 3 kW cả ngày');
      if (d.day === today) notes.push(`hôm nay, ${hoursToday.toFixed(1)} giờ`);
      if (notes.length && d.day !== today) odd.push(`${d.day}: ${notes.join(', ')}`);
      if (d.day === today && (notes.length > 1)) odd.push(`${d.day}: ${notes.join(', ')}`);
      console.log(
        `${d.day}  | ${pad(kwh(d.edis), 7)}  ${pad(kwh(d.echg), 7)}  ${pad(kwh(d.eimp), 8)}  ${pad(kwh(d.eexp), 8)} | ${pad(avgKw.toFixed(2), 6)} kW | ${notes.join(', ')}`,
      );
    }
    if (days.length === 0) console.log('(không có)');

    // Days with no row in between = device offline (energy lands on the reconnect day).
    const missing = [];
    for (let i = 1; i < days.length; i++) {
      const gap = (new Date(days[i].day) - new Date(days[i - 1].day)) / 86400000;
      if (gap > 1) missing.push(`${days[i - 1].day} → ${days[i].day} (${gap - 1} ngày trống, điện dồn vào ${days[i].day})`);
    }
    console.log('\n== Ngày trống (máy mất kết nối)');
    console.log(missing.length ? missing.join('\n') : '(không có)');

    if (all[0]) {
      const a = all[0];
      console.log(`\n== Tổng mọi ngày (${a.n} ngày từ ${a.first})`);
      console.log(`Pin xả ${kwh(a.edis)}  Pin sạc ${kwh(a.echg)}  Lấy lưới ${kwh(a.eimp)}  Đẩy lưới ${kwh(a.eexp)} kWh`);
      if (data?.etotMax) {
        console.log(
          `$ETOT (trọn đời máy): Pin xả ${kwh(data.etotMax.EDIS)}  Pin sạc ${kwh(data.etotMax.ECHG)}  Lấy lưới ${kwh(data.etotMax.EIMP)}  Đẩy lưới ${kwh(data.etotMax.EEXP)} kWh`,
        );
        console.log('(tổng các ngày phải ≤ $ETOT: phần chênh là điện trước khi máy lên server)');
        if (a.edis > data.etotMax.EDIS + 1000) odd.push('Tổng Pin xả các ngày LỚN HƠN $ETOT: có phần bị đếm thừa');
      }
    }

    const logs = await db
      .collection('tracklogerrors')
      .find({ deviceId }, { projection: { errorCode: 1, errorMessage: 1, createdAt: 1 } })
      .sort({ createdAt: -1 })
      .limit(20)
      .toArray();
    console.log(`\n== Log ESP gần đây (${logs.length}, giờ VN)`);
    for (const l of logs) console.log(`${vnTime(l.createdAt)}  ${l.errorCode}  ${l.errorMessage ?? ''}`);

    console.log('\n== Ngày bất thường');
    console.log(odd.length ? odd.join('\n') : '(không có)');
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
