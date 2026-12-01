#!/usr/bin/env node
/**
 * CHỈ ĐỌC. Vì sao một máy hòa lưới không được nhận diện firmware STM32.
 *
 *   node scripts/check-stm.js GTIControl479
 *
 * In ra: bản ghi thiết bị (ESP, STM32, giao thức), khung dữ liệu gần nhất
 * (đếm số trường: 8 / 10 / 12 / 13), log lỗi ESP gần đây, và kết luận.
 * Đọc MONGODB_URI / MONGODB_USERNAME / MONGODB_PASSWORD / MONGODB_DATABASE từ .env.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');

const cmp = (a, b) => {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
};
const fields = (v) => {
  const p = String(v ?? '').split('#');
  if (p.length && p[p.length - 1].trim() === '') p.pop();
  return p;
};

async function main() {
  const id = process.argv[2];
  if (!id) throw new Error('Cách dùng: node scripts/check-stm.js <deviceId>');
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI not set (.env)');
  const client = new MongoClient(uri, {
    auth: process.env.MONGODB_USERNAME
      ? { username: process.env.MONGODB_USERNAME, password: process.env.MONGODB_PASSWORD }
      : undefined,
  });
  await client.connect();
  const db = client.db(process.env.MONGODB_DATABASE || undefined);
  try {
    const devs = await db
      .collection('devices')
      .find(
        { deviceId: id },
        {
          projection: {
            userId: 1, kind: 1, firmwareVersion: 1, stmFwVersion: 1, stmFwCrc: 1, stmHw: 1,
            stmInfoAt: 1, stmOta: 1, stmProtocol: 1, autoCalculate: 1, updatedAt: 1,
          },
        },
      )
      .toArray();
    console.log(`\n== Bản ghi thiết bị (${devs.length})`);
    for (const d of devs) console.log(JSON.stringify(d, null, 1));

    const data = await db
      .collection('inverterdatas')
      .find({ deviceId: id }, { projection: { userId: 1, value: 1, updatedAt: 1 } })
      .sort({ updatedAt: -1 })
      .limit(3)
      .toArray();
    console.log(`\n== Khung dữ liệu gần nhất (${data.length})`);
    for (const x of data) {
      const f = fields(x.value);
      console.log(`  uid=${x.userId} lúc ${x.updatedAt?.toISOString?.() ?? x.updatedAt} -> ${f.length} trường${f.length >= 13 ? `, trường 13 = "${f[12]}"` : ''}`);
      console.log(`    ${x.value}`);
    }

    const logs = await db
      .collection('tracklogerrors')
      .find({ deviceId: id }, { projection: { errorCode: 1, errorMessage: 1, createdAt: 1 } })
      .sort({ createdAt: -1 })
      .limit(15)
      .toArray();
    console.log(`\n== Log ESP gần đây (${logs.length})`);
    for (const l of logs) console.log(`  ${l.createdAt?.toISOString?.()} ${l.errorCode}: ${String(l.errorMessage).slice(0, 160)}`);

    console.log('\n== Kết luận');
    if (!devs.length) console.log('  !! Không có bản ghi thiết bị nào với mã này.');
    for (const d of devs) {
      const tag = `[uid ${d.userId}]`;
      if (d.kind !== 'inverter') console.log(`  ${tag} kind = ${d.kind} (không phải inverter)`);
      const esp = d.firmwareVersion;
      if (!esp) console.log(`  ${tag} Chưa biết bản ESP.`);
      else if (cmp(esp, '1.0.15') < 0) console.log(`  ${tag} ESP ${esp} < 1.0.15: BỎ khung 13 trường của STM32 mới -> cần cập nhật ESP.`);
      const v = d.stmFwVersion;
      if (!v) console.log(`  ${tag} Chưa có phiên bản STM32 (server chưa nhận khung 13 trường nào cho bản ghi này).`);
      else {
        const m = /^v?(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/i.exec(String(v).trim());
        if (!m) console.log(`  ${tag} Phiên bản "${v}" sai dạng x.y.z.`);
        else if (Number(m[2]) < 1) console.log(`  ${tag} Phiên bản "${v}": số giữa (mã điện áp) = 0 -> server báo version_unknown.`);
        else if (![2, 3].includes(Number(m[1]))) console.log(`  ${tag} Phiên bản "${v}": chip ${m[1]} chưa có trong danh sách (chỉ 2 = G431, 3 = F303).`);
        else console.log(`  ${tag} Phiên bản "${v}" đọc được: chip ${m[1] === '3' ? 'F303' : 'G431'}, ${Number(m[2]) * 12}V. Nếu vẫn không có bản cập nhật: chưa có file firmware cho chip/điện áp này trong CMS.`);
      }
      if (d.stmProtocol && d.stmProtocol !== 'auto') console.log(`  ${tag} Giao thức STM đặt cứng = ${d.stmProtocol} (CMS).`);
    }
    const uids = new Set(devs.map((d) => d.userId));
    for (const x of data) {
      if (!uids.has(x.userId)) console.log(`  !! Dữ liệu gửi bằng uid ${x.userId} nhưng không có bản ghi thiết bị của uid đó -> phiên bản STM32 không lưu được.`);
    }
    if (data[0]) {
      const n = fields(data[0].value).length;
      if (n < 13) console.log(`  Khung gần nhất chỉ ${n} trường: STM32 chưa gửi phiên bản (firmware STM cũ, hoặc ESP chưa nhận khung mới).`);
    }
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error('LỖI:', e.message);
  process.exit(1);
});
