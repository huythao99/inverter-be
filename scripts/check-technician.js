#!/usr/bin/env node
/**
 * CHỈ ĐỌC. Vì sao một tài khoản kỹ thuật viên không thấy tab "Kỹ thuật".
 *
 *   node scripts/check-technician.js tranvanhiep00595@gmail.com
 *
 * So uid Firebase của email (tài khoản đang đăng nhập app / web) với uid lưu
 * trong bản ghi kỹ thuật viên (CMS), đếm máy được gán, máy tài khoản này sở hữu.
 * Đọc MONGODB_* và FIREBASE_PROJECT_ID / FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY từ .env.
 */
require('dotenv').config();
const { MongoClient } = require('mongodb');
const admin = require('firebase-admin');

async function main() {
  const email = (process.argv[2] || '').trim().toLowerCase();
  if (!email) throw new Error('Cách dùng: node scripts/check-technician.js <email>');

  admin.initializeApp({
    credential: admin.credential.cert({
      projectId: process.env.FIREBASE_PROJECT_ID,
      clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
      privateKey: (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    }),
  });
  let fb = null;
  try {
    fb = await admin.auth().getUserByEmail(email);
  } catch (e) {
    console.log(`Firebase: không có tài khoản ${email} (${e.code || e.message})`);
  }
  if (fb) {
    console.log('\n== Tài khoản Firebase');
    console.log(
      JSON.stringify(
        {
          uid: fb.uid,
          email: fb.email,
          providers: fb.providerData.map((p) => p.providerId),
          disabled: fb.disabled,
          lastSignIn: fb.metadata.lastSignInTime,
        },
        null,
        1,
      ),
    );
  }

  const client = new MongoClient(process.env.MONGODB_URI, {
    auth: process.env.MONGODB_USERNAME
      ? { username: process.env.MONGODB_USERNAME, password: process.env.MONGODB_PASSWORD }
      : undefined,
  });
  await client.connect();
  const db = client.db(process.env.MONGODB_DATABASE || undefined);
  try {
    const techs = await db
      .collection('technicians')
      .find({ $or: [{ email }, ...(fb ? [{ uid: fb.uid }] : [])] })
      .toArray();
    console.log(`\n== Bản ghi kỹ thuật viên (${techs.length})`);
    for (const t of techs) {
      const n = await db.collection('technician_devices').countDocuments({ technicianUid: t.uid });
      console.log(
        JSON.stringify(
          { _id: t._id, uid: t.uid, email: t.email, name: t.name, active: t.active, level: t.level, assigned: n },
          null,
          1,
        ),
      );
    }
    const owned = fb
      ? await db.collection('devices').find({ userId: fb.uid }, { projection: { deviceId: 1, kind: 1 } }).toArray()
      : [];
    console.log(`\n== Máy tài khoản này sở hữu (${owned.length}): ${owned.map((d) => d.deviceId).join(', ')}`);

    console.log('\n== Kết luận');
    if (!fb) console.log('- Email không có tài khoản Firebase.');
    else if (!techs.length) console.log('- Email này chưa được tạo làm kỹ thuật viên trong CMS.');
    else if (!techs.some((t) => t.uid === fb.uid)) {
      console.log(
        `- uid kỹ thuật viên (${techs.map((t) => t.uid).join(', ')}) KHÁC uid đang đăng nhập (${fb.uid}): ` +
          'xoá kỹ thuật viên trong CMS rồi tạo lại bằng email này.',
      );
    } else {
      console.log('- uid khớp: API /api/user/technician/me phải trả technician=true. Kiểm tra bản web / backend đang chạy.');
    }
  } finally {
    await client.close();
  }
}

main().catch((e) => {
  console.error(e.message || e);
  process.exit(1);
});
