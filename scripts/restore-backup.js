// ซ้อมกู้คืน backup ลงฐานข้อมูล "ปลายทางที่ว่างเปล่า" แล้วเทียบจำนวนแถวกับที่ไฟล์ backup ระบุไว้
//
// วิธีใช้ (ห้ามชี้ไปที่ฐานข้อมูลจริง):
//   1. สร้าง Postgres ใหม่ที่ว่างเปล่า (เช่น เพิ่ม Postgres อีกตัวใน Railway หรือ DB บนเครื่องตัวเอง)
//   2. รันแอปหนึ่งครั้งโดยชี้ DATABASE_URL ไปที่ DB ใหม่นั้น เพื่อให้ initDB() สร้างตารางให้ แล้วหยุดแอป
//      (initDB ใส่ข้อมูลตั้งต้นไว้ด้วย สคริปต์นี้จะล้างทุกตารางในปลายทางก่อนกู้ให้เอง)
//   3. TARGET_DATABASE_URL="postgres://..." node scripts/restore-backup.js path/to/backup.sql.gz --yes
//   เพิ่ม --dry-run เพื่อดูว่าไฟล์ backup มีกี่ตาราง/กี่แถวโดยไม่ต่อฐานข้อมูล
const fs = require('fs');
const zlib = require('zlib');
const { Client, types } = require('pg');

types.setTypeParser(1114, s => s); // เหมือน server.js: ไม่ให้ TIMESTAMP กลายเป็น Date

const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
const flag = f => args.includes(f);

function fail(msg) { console.error('ERROR: ' + msg); process.exit(1); }
if (!file) fail('ระบุไฟล์ backup (.sql หรือ .sql.gz)');
if (!fs.existsSync(file)) fail('ไม่พบไฟล์: ' + file);

let raw = fs.readFileSync(file);
if (file.endsWith('.gz') || (raw[0] === 0x1f && raw[1] === 0x8b)) raw = zlib.gunzipSync(raw);
const sql = raw.toString('utf8');

// จำนวนแถวที่ไฟล์บอกไว้ จากบรรทัดคอมเมนต์ "-- ชื่อตาราง (N rows)"
const expected = {};
for (const m of sql.matchAll(/^-- ([A-Za-z0-9_]+) \((\d+) rows\)$/gm)) expected[m[1]] = parseInt(m[2], 10);
const tableNames = Object.keys(expected);
console.log(`ไฟล์: ${file} (${(sql.length / 1024 / 1024).toFixed(2)} MB, ${tableNames.length} ตารางที่มีข้อมูล)`);
if (!tableNames.length) fail('ไม่พบข้อมูลตารางในไฟล์นี้ — ไม่ใช่ไฟล์ backup ของระบบนี้?');
if (flag('--dry-run')) {
  for (const t of tableNames) console.log(`  ${t}: ${expected[t]} แถว`);
  process.exit(0);
}

const target = process.env.TARGET_DATABASE_URL;
if (!target) fail('ต้องตั้ง TARGET_DATABASE_URL (ฐานข้อมูลปลายทางที่ว่างเปล่า)');
if (process.env.DATABASE_URL && target === process.env.DATABASE_URL)
  fail('TARGET_DATABASE_URL เหมือน DATABASE_URL (ฐานข้อมูลจริง) — ยกเลิกเพื่อความปลอดภัย');
const host = new URL(target).host;
if (!flag('--yes')) fail(`จะกู้คืนลงฐานข้อมูล ${host} — ใส่ --yes เพื่อยืนยัน`);

(async () => {
  const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host);
  const client = new Client({ connectionString: target, ssl: isLocal ? false : { rejectUnauthorized: false } });
  await client.connect();
  try {
    const hasSchema = await client.query(`SELECT to_regclass('public.users') AS t`);
    if (!hasSchema.rows[0].t) fail('ปลายทางยังไม่มีตาราง — รันแอปหนึ่งครั้งชี้ DB นี้เพื่อสร้าง schema ก่อน (ดูขั้นตอนที่ 2 ด้านบนไฟล์)');
    // initDB() ของแอปใส่ข้อมูลตั้งต้นไว้ (admin 1 คน, พนักงานตัวอย่าง, โพสต์ต้อนรับ) ซึ่งจะชน primary key กับข้อมูลใน backup
    // จึงล้างทุกตารางในฐานข้อมูลปลายทางก่อนกู้ (ในธุรกรรมเดียวกัน) — อนุญาตเฉพาะ DB ที่มีผู้ใช้ไม่เกิน 1 คน (แค่ admin ตั้งต้น)
    const existing = await client.query('SELECT COUNT(*)::int AS n FROM users');
    if (existing.rows[0].n > 1 && !flag('--force'))
      fail(`ปลายทางมีผู้ใช้อยู่แล้ว ${existing.rows[0].n} คน (ไม่ใช่ DB ว่าง) และสคริปต์จะล้างข้อมูลทั้งหมดก่อนกู้ — ถ้าตั้งใจจริงใส่ --force`);

    const tablesR = await client.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> 'user_sessions'`);
    const wipe = tablesR.rows.length
      ? `TRUNCATE ${tablesR.rows.map(r => `"${r.tablename}"`).join(', ')} RESTART IDENTITY CASCADE;\n`
      : '';
    if (!/BEGIN;/.test(sql)) fail('ไฟล์ backup ไม่มี BEGIN; — รูปแบบไม่ตรงกับที่ระบบสร้าง');
    const fullSql = sql.replace('BEGIN;', 'BEGIN;\n' + wipe);

    console.log(`กำลังกู้คืนลง ${host} ...`);
    const t0 = Date.now();
    await client.query(fullSql); // ห่อด้วย BEGIN/COMMIT เอง ถ้าพลาดกลางทางจะ rollback ทั้งหมด (รวมการล้างตาราง)
    console.log(`กู้คืนเสร็จใน ${((Date.now() - t0) / 1000).toFixed(1)} วินาที — ตรวจจำนวนแถว:`);

    let bad = 0;
    for (const t of tableNames) {
      const r = await client.query(`SELECT COUNT(*)::int AS n FROM "${t}"`);
      const ok = r.rows[0].n === expected[t];
      if (!ok) bad++;
      console.log(`  ${ok ? 'OK ' : 'ผิด'} ${t}: ไฟล์ ${expected[t]} / ในฐานข้อมูล ${r.rows[0].n}`);
    }
    console.log(bad ? `\nพบ ${bad} ตารางที่จำนวนแถวไม่ตรง` : '\nจำนวนแถวตรงกันทุกตาราง — backup ชุดนี้กู้คืนได้จริง');
    process.exitCode = bad ? 2 : 0;
  } finally {
    await client.end();
  }
})().catch(e => fail(e.message));
