#!/usr/bin/env node
/**
 * CHỈ ĐỌC. "Hôm nay" của một máy inverter (hòa lưới): so số trong Redis,
 * trong Mongo (dailytotals) và số API /day-totals trả cho app.
 *
 *   node scripts/check-today.js GTIControl809 [YYYY-MM-DD, mặc định hôm nay giờ VN]
 *
 * Luồng: khung dữ liệu -> Redis daily_totals:{uid}:{dev}:{ngày} -> 5 phút/lần
 * ghi sang Mongo dailytotals -> app đọc /api/user/devices/:id/day-totals
 * (chỉ đọc Mongo). Máy odometer (autoCalculate) thì Mongo giữ số công tơ,
 * API trừ với cuối ngày trước.
 * Đọc MONGODB_* và REDIS_HOST / REDIS_PORT / REDIS_DB / REDIS_PASSWORD từ .env.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');
const Redis = require('ioredis');

const VN = 7 * 3600 * 1000;
const vnDay = (d) => new Date(new Date(d).getTime() + VN).toISOString().slice(0, 10);
const vnTime = (d) => (d ? new Date(new Date(d).getTime() + VN).toISOString().replace('T', ' ').slice(0, 19) : '-');
const dayStart = (key) => new Date(new Date(`${key}T00:00:00Z`).getTime() - VN);
const n = (x, k = 4) => (x === null || x === undefined || !isFinite(Number(x)) ? '-' : Number(x).toFixed(k));

async function main() {
  const id = process.argv[2];
  const day = process.argv[3] || vnDay(Date.now());
  if (!id) throw new Error('Cách dùng: node scripts/check-today.js <deviceId> [YYYY-MM-DD]');
  const client = new MongoClient(process.env.MONGODB_URI, {
    auth: process.env.MONGODB_USERNAME
      ? { username: process.env.MONGODB_USERNAME, password: process.env.MONGODB_PASSWORD }
      : undefined,
  });
  const redis = new Redis({
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT) || 6379,
    db: Number(process.env.REDIS_DB) || 0,
    password: process.env.REDIS_PASSWORD || undefined,
    lazyConnect: true,
    maxRetriesPerRequest: 1,
  });
  redis.on('error', () => {});
  await client.connect();
  const db = client.db(process.env.MONGODB_DATABASE || undefined);
  try {
    const devs = await db
      .collection('devices')
      .find({ deviceId: id }, { projection: { userId: 1, kind: 1, firmwareVersion: 1, autoCalculate: 1, deletedAt: 1 } })
      .toArray();
    console.log(`\n== Thiết bị ${id}, ngày ${day} (giờ VN), bây giờ ${vnTime(new Date())}`);
    if (devs.length === 0) {
      console.log('Không có trong devices');
      return;
    }
    for (const d of devs) console.log(JSON.stringify({ ...d, _id: undefined, userId: `${String(d.userId).slice(0, 6)}…` }));
    const dev = devs.find((d) => !d.deletedAt) ?? devs[0];
    const { userId } = dev;

    const data = await db
      .collection('inverterdatas')
      .findOne({ userId, deviceId: id }, { projection: { value: 1, updatedAt: 1 } });
    console.log('\n== Khung dữ liệu mới nhất');
    if (data) {
      const parts = String(data.value ?? '').split('#');
      console.log(`${vnTime(data.updatedAt)}  ${parts.length} trường  ${data.value}`);
    } else {
      console.log('(không có)');
    }

    console.log('\n== Redis');
    try {
      await redis.connect();
      const key = `daily_totals:${userId}:${id}:${day}`;
      const h = await redis.hgetall(key);
      const ttl = await redis.ttl(key);
      const dirty = await redis.sismember('daily_totals:dirty', `${userId}:${id}:${day}`);
      console.log(`${key.replace(userId, `${String(userId).slice(0, 6)}…`)}`);
      console.log(Object.keys(h).length ? JSON.stringify(h) : '(không có key)');
      console.log(`TTL ${ttl}s · đang chờ ghi Mongo (dirty): ${dirty ? 'CÓ' : 'không'}`);
      const prevDay = await redis.get('daily_totals:previous_day');
      console.log(`previous_day = ${prevDay ?? '-'}`);
      const otherKeys = await redis.keys(`daily_totals:*:${id}:*`);
      const others = otherKeys.filter((k) => k !== key);
      if (others.length) console.log(`key khác của máy: ${others.map((k) => k.split(':').slice(-1)[0]).join(', ')}`);
      const otherUid = otherKeys.filter((k) => !k.includes(`:${userId}:`));
      if (otherUid.length) console.log(`!! key dưới userId KHÁC: ${otherUid.length} (máy đổi chủ?)`);
    } catch (e) {
      console.log(`Không đọc được Redis: ${e.message}`);
    }

    console.log('\n== Mongo dailytotals (đúng bộ lọc API dùng)');
    const start = dayStart(day);
    const end = new Date(start.getTime() + 86400000 - 1);
    const recs = await db
      .collection('dailytotals')
      .find({ userId, deviceId: id, date: { $gte: start, $lte: end } })
      .sort({ date: 1, createdAt: 1 })
      .toArray();
    if (recs.length === 0) console.log('(không có bản ghi nào cho ngày này)');
    let sumA = 0;
    let sumA2 = 0;
    for (const r of recs) {
      const live = !r.deletedAt;
      console.log(
        `date=${new Date(r.date).toISOString()} totalA=${n(r.totalA)} totalA2=${n(r.totalA2)} auto=${!!r.autoCalculate} ` +
          `updated=${vnTime(r.updatedAt)}${live ? '' : `  ĐÃ XOÁ ${vnTime(r.deletedAt)}`}`,
      );
      if (live && !r.autoCalculate) {
        sumA += r.totalA || 0;
        sumA2 += r.totalA2 || 0;
      }
    }
    const anyUid = await db
      .collection('dailytotals')
      .find({ deviceId: id, userId: { $ne: userId }, date: { $gte: start, $lte: end } })
      .project({ userId: 1, totalA: 1, totalA2: 1 })
      .toArray();
    if (anyUid.length) console.log(`!! ${anyUid.length} bản ghi cùng ngày dưới userId KHÁC (máy đổi chủ?)`);

    console.log('\n== API /day-totals sẽ trả (máy không phải odometer)');
    if (recs.some((r) => r.autoCalculate && !r.deletedAt)) {
      console.log('Máy odometer: API = số công tơ cuối ngày − cuối ngày trước (xem scripts/check-daily.js)');
    } else {
      console.log(`totalA=${n(sumA, 2)} totalA2=${n(sumA2, 2)} kWh`);
    }
  } finally {
    redis.disconnect();
    await client.close();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
