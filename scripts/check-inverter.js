#!/usr/bin/env node
/**
 * CHỈ ĐỌC. Máy hòa lưới không chạy / chạy sai giờ: gom mọi thứ quyết định máy
 * chạy hay dừng, theo giờ VN.
 *
 *   node scripts/check-inverter.js GTIControl809 [số ngày, mặc định 3]
 *
 * In ra: khung dữ liệu mới nhất, cài đặt (bật / tắt hòa lưới), lịch đã lưu
 * (giờ UTC lưu trong DB đổi lại giờ VN, áp ngắt, công suất), danh sách đen,
 * nhóm chia sẻ công suất, lịch sử thay đổi (audit_logs), log ESP
 * (tracklogerrors) và điện năng từng ngày (Mongo + Redis).
 * Đọc MONGODB_* và REDIS_* từ .env.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');
const Redis = require('ioredis');

const VN = 7 * 3600 * 1000;
const vnDay = (d) => new Date(new Date(d).getTime() + VN).toISOString().slice(0, 10);
const vnTime = (d) => (d ? new Date(new Date(d).getTime() + VN).toISOString().replace('T', ' ').slice(0, 19) : '-');
const dayStart = (key) => new Date(new Date(`${key}T00:00:00Z`).getTime() - VN);
const n = (x, k = 2) => (x === null || x === undefined || !isFinite(Number(x)) ? '-' : Number(x).toFixed(k));
const short = (uid) => `${String(uid).slice(0, 6)}…`;

// "HH:MM" stored in UTC (end may be >= 24:00) -> VN "HH:MM".
function utcToVn(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || '');
  if (!m) return `?${hhmm}`;
  const mins = (((Number(m[1]) * 60 + Number(m[2]) + 7 * 60) % 1440) + 1440) % 1440;
  return `${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}`;
}

// value = VVVV PPPP: cut-off voltage x100, max discharge power + 1000.
function slotValue(v) {
  if (!/^\d{8}$/.test(v || '')) return `value=${v} (không đủ 8 số: ESP bỏ qua khung này)`;
  return `ngắt ${n(Number(v.slice(0, 4)) / 100, 2)} V, công suất ${Number(v.slice(4)) - 1000} W`;
}

function printSchedule(s) {
  if (!s) return console.log('(không có)');
  const slots = String(s).split('#').filter(Boolean);
  for (const slot of slots) {
    const p = Object.fromEntries(slot.split('&').map((kv) => kv.split('=')));
    console.log(
      `  VN ${utcToVn(p.start)} → ${utcToVn(p.end)}   (UTC lưu ${p.start}→${p.end})   ${slotValue(p.value)}`,
    );
  }
}

async function main() {
  const id = process.argv[2];
  const nDays = Number(process.argv[3]) || 3;
  if (!id) throw new Error('Cách dùng: node scripts/check-inverter.js <deviceId> [ngày]');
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
  const since = new Date(Date.now() - nDays * 86400000);
  try {
    const dev = await db
      .collection('devices')
      .findOne(
        { deviceId: id, deletedAt: null },
        { projection: { userId: 1, kind: 1, firmwareVersion: 1, stmFwVersion: 1, autoCalculate: 1 } },
      );
    console.log(`\n== ${id} · bây giờ ${vnTime(new Date())} (giờ VN) · ${nDays} ngày gần đây`);
    if (!dev) return console.log('Không có trong devices');
    const { userId } = dev;
    console.log(JSON.stringify({ ...dev, _id: undefined, userId: short(userId) }));

    const data = await db.collection('inverterdatas').findOne({ userId, deviceId: id });
    console.log('\n== Khung dữ liệu mới nhất');
    console.log(data ? `${vnTime(data.updatedAt)}  ${data.value}` : '(không có)');

    const setting = await db.collection('invertersettings').findOne({ userId, deviceId: id });
    console.log('\n== Cài đặt');
    console.log(
      setting
        ? `value=${setting.value}  hòa lưới: ${setting.gridTieOff ? 'TẮT (gridTieOff)' : 'bật'}  sửa lúc ${vnTime(setting.updatedAt)}`
        : '(không có)',
    );

    const sched = await db.collection('inverterschedules').findOne({ userId, deviceId: id });
    console.log('\n== Lịch đã lưu');
    if (sched) {
      console.log(`lịch: ${sched.enabled === false ? 'TẮT (máy chạy theo cài đặt)' : 'bật'} · sửa lúc ${vnTime(sched.updatedAt)}`);
      printSchedule(sched.schedule);
    } else {
      console.log('(không có)');
    }

    const black = await db.collection('blacklistdevices').findOne({ deviceId: id });
    if (black) console.log(`\n!! Máy trong danh sách đen: ${JSON.stringify({ ...black, _id: undefined })}`);
    const groups = await db
      .collection('sharegroups')
      .find({ $or: [{ deviceIds: id }, { 'devices.deviceId': id }, { 'members.deviceId': id }] })
      .project({ name: 1, enabled: 1, updatedAt: 1 })
      .toArray();
    if (groups.length) console.log(`\n== Nhóm chia sẻ công suất: ${groups.map((g) => `${g.name ?? g._id}${g.enabled === false ? ' [tắt]' : ''} (${vnTime(g.updatedAt)})`).join(', ')}`);

    const audits = await db
      .collection('audit_logs')
      .find({ deviceId: id, createdAt: { $gte: since } })
      .sort({ createdAt: 1 })
      .toArray();
    console.log(`\n== Lịch sử thay đổi (${audits.length})`);
    for (const a of audits) {
      console.log(`${vnTime(a.createdAt)}  ${a.action}/${a.source}  ${a.actorLabel ?? ''}  ${a.summary ?? ''}`);
      if (a.action === 'schedule' && a.after) {
        console.log('  lịch sau khi sửa:');
        printSchedule(a.after);
      }
    }

    const logs = await db
      .collection('tracklogerrors')
      .find({ deviceId: id, createdAt: { $gte: since } })
      .sort({ createdAt: 1 })
      .toArray();
    console.log(`\n== Log ESP (${logs.length})`);
    for (const l of logs.slice(-80)) console.log(`${vnTime(l.createdAt)}  ${l.errorCode}  ${l.errorMessage ?? ''}`);

    console.log('\n== Điện năng từng ngày (kWh): Mongo | Redis');
    try {
      await redis.connect();
    } catch {
      // printed below as '-'
    }
    for (let i = nDays; i >= 0; i--) {
      const day = vnDay(Date.now() - i * 86400000);
      const recs = await db
        .collection('dailytotals')
        .find({ userId, deviceId: id, date: { $gte: dayStart(day), $lt: new Date(dayStart(day).getTime() + 86400000) } })
        .toArray();
      const live = recs.filter((r) => !r.deletedAt);
      const a = live.reduce((s, r) => s + (r.totalA || 0), 0);
      const a2 = live.reduce((s, r) => s + (r.totalA2 || 0), 0);
      let red = '-';
      try {
        const h = await redis.hgetall(`daily_totals:${userId}:${id}:${day}`);
        if (Object.keys(h).length) red = `${n(h.totalA, 3)} / ${n(h.totalA2, 3)}`;
      } catch {
        // no redis
      }
      const upd = live.map((r) => vnTime(r.updatedAt)).join(',');
      console.log(`${day}  ${n(a, 3)} / ${n(a2, 3)}  | ${red}   ${live.some((r) => r.autoCalculate) ? '(odometer)' : ''} ghi lần cuối ${upd || '-'}`);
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
