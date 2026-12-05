#!/usr/bin/env node
/**
 * CHỈ ĐỌC. Vì sao lịch theo giờ của một máy hybrid cứ "Đang gửi lịch xuống thiết bị…".
 *
 *   node scripts/check-schedule.js HybridControl0074
 *
 * In ra: phiên bản ESP32, lịch server đang giữ (ver), trạng thái $SCHED máy báo
 * (VER, ST, lúc nào), lần cuối thấy máy, log ESP liên quan, và kết luận.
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
const ago = (d) => (d ? `${Math.round((Date.now() - new Date(d).getTime()) / 1000)} s trước` : 'chưa có');

async function main() {
  const id = process.argv[2];
  if (!id) throw new Error('Cách dùng: node scripts/check-schedule.js <deviceId>');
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
    const dev = await db
      .collection('devices')
      .findOne({ deviceId: id }, { projection: { userId: 1, kind: 1, firmwareVersion: 1, updatedAt: 1 } });
    console.log('\n== Thiết bị');
    console.log(JSON.stringify(dev, null, 1));
    const uid = dev?.userId;

    const set = await db
      .collection('hybridsettings')
      .findOne({ deviceId: id, ...(uid ? { userId: uid } : {}) }, { projection: { hourly: 1 } });
    console.log('\n== Lịch server giữ (hybridsettings.hourly)');
    console.log(JSON.stringify(set?.hourly ?? null, null, 1));

    const data = await db.collection('hybriddatas').findOne(
      { deviceId: id, ...(uid ? { userId: uid } : {}) },
      { projection: { sched: 1, schedAt: 1, lastSeenAt: 1, tlmAt: 1, cfgAt: 1, 'tlm.SRC': 1 } },
    );
    console.log('\n== Máy báo ($SCHED)');
    console.log(JSON.stringify({ ...data, schedAgo: ago(data?.schedAt), lastSeenAgo: ago(data?.lastSeenAt) }, null, 1));

    const logs = await db
      .collection('tracklogerrors')
      .find(
        { deviceId: id, errorCode: { $regex: '^(SCHED|STM_SET|STM_TIMEOUT|MQTT|NTP|FOTA|OTA)' } },
        { projection: { errorCode: 1, errorMessage: 1, createdAt: 1 } },
      )
      .sort({ createdAt: -1 })
      .limit(15)
      .toArray();
    console.log(`\n== Log ESP liên quan (${logs.length})`);
    for (const l of logs) console.log(`${new Date(l.createdAt).toISOString()}  ${l.errorCode}  ${l.errorMessage ?? ''}`);

    console.log('\n== Kết luận');
    const fw = dev?.firmwareVersion;
    const ver = set?.hourly?.ver;
    const devVer = data?.sched?.VER;
    if (!fw || cmp(fw, '1.3.11') < 0) {
      console.log(`- ESP32 đang chạy ${fw ?? '?'}: cần 1.3.11 mới chạy lịch (không báo $SCHED).`);
    }
    if (!data?.lastSeenAt || Date.now() - new Date(data.lastSeenAt).getTime() > 60000) {
      console.log('- Server không nhận dữ liệu từ máy trong 1 phút gần đây: máy offline / mất MQTT.');
    }
    if (!data?.sched) {
      console.log('- Chưa từng nhận $SCHED: ESP chưa chạy firmware có lịch, hoặc backend chưa deploy bản nhận $SCHED.');
    } else if (Number(devVer) !== ver) {
      console.log(`- Máy chạy VER=${devVer}, server ver=${ver}: server sẽ gửi lại khi máy báo $SCHED (≤ 10 phút).`);
      if (!logs.some((l) => l.errorCode === 'SCHED_SET')) {
        console.log('  Không có log SCHED_SET: ESP chưa nhận được lệnh SCHED (cmd/action).');
      }
    } else {
      console.log(`- Đã đồng bộ (VER=${devVer}, ST=${data.sched.ST}).`);
    }
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
