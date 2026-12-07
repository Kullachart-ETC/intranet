const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const { Pool, types } = require('pg');
const path = require('path');
const nodemailer = require('nodemailer');
const zlib = require('zlib');

// TIMESTAMP columns (OID 1114) throughout this app hold naive "Thai wall-clock" digits with
// no real timezone attached (e.g. leave start/end times are built as plain "YYYY-MM-DDTHH:MM:SS"
// strings on the client and stored as-is). pg's default parser turns that into a JS Date object,
// and Date objects auto-serialize to UTC (a trailing "Z") when a route does res.json(...) --
// so the browser, correctly reading that "Z" as real UTC, shifts the displayed time by +7h for
// any Thai user. Returning the raw string instead of a Date object skips that whole detour: the
// same digits go all the way from submission to display with no implicit timezone re-labeling.
types.setTypeParser(1114, str => str);

const app = express();

// Express 4 ไม่จับ error จาก async handler ให้ — ถ้า query พลาดจะกลายเป็น unhandled rejection (ทำให้โปรเซสล้มบน Node รุ่นใหม่)
// ห่อ async handler ทุกตัวที่ลงทะเบียนผ่าน app.get/post/put/delete/patch ให้ส่ง error ต่อไปยัง error middleware ท้ายไฟล์
['get', 'post', 'put', 'delete', 'patch'].forEach(method => {
  const orig = app[method].bind(app);
  app[method] = (...args) => {
    if (method === 'get' && args.length === 1) return orig(...args); // app.get('setting')
    return orig(...args.map(a =>
      (typeof a === 'function' && a.constructor.name === 'AsyncFunction')
        ? (req, res, next) => a(req, res, next).catch(next)
        : a
    ));
  };
});

process.on('unhandledRejection', err => console.error('Unhandled rejection:', err));
process.on('uncaughtException', err => {
  console.error('Uncaught exception, exiting so the host restarts a clean process:', err);
  setTimeout(() => process.exit(1), 200);
});

// ใช้กับตัวเช็คสถานะภายนอก (เช่น UptimeRobot) — วางก่อน session/auth เพื่อไม่ต้องล็อกอิน
app.get('/health', async (req, res) => {
  try {
    await Promise.race([
      pool.query('SELECT 1'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('db timeout')), 3000))
    ]);
    res.json({ ok: true, db: true });
  } catch (e) {
    res.status(503).json({ ok: false, db: false });
  }
});

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Railway ต้องใช้ SSL; ถ้า Postgres อยู่เครื่องเดียวกับแอป (เช่น VPS) ตั้ง DATABASE_SSL=false
  ssl: process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false }
});
// connection ที่ว่างอยู่ถูกตัดโดย DB (เช่น DB รีสตาร์ท) จะ emit 'error' — ถ้าไม่มี listener โปรเซสจะ crash
pool.on('error', err => console.error('Postgres pool error:', err.message));

// เก็บ session ใน Postgres แทน MemoryStore เพื่อไม่ให้ทุกคนหลุดออกจากระบบทุกครั้งที่ deploy/รีสตาร์ท
// (ตาราง user_sessions ไม่ถูกรวมในไฟล์ backup — ดู generateBackupSQL)
class PgSessionStore extends session.Store {
  constructor(db) {
    super();
    this.db = db;
    this.ready = db.query(`
      CREATE TABLE IF NOT EXISTS user_sessions (
        sid TEXT PRIMARY KEY,
        sess JSONB NOT NULL,
        expire TIMESTAMPTZ NOT NULL
      );
      CREATE INDEX IF NOT EXISTS user_sessions_expire_idx ON user_sessions (expire);
    `);
    this.ready.catch(e => console.error('user_sessions init failed:', e.message));
    setInterval(() => {
      db.query('DELETE FROM user_sessions WHERE expire < NOW()').catch(() => {});
    }, 60 * 60 * 1000).unref();
  }
  async _run(cb, fn) {
    try { await this.ready; cb(null, await fn()); } catch (e) { cb(e); }
  }
  get(sid, cb) {
    this._run(cb, async () => {
      const r = await this.db.query('SELECT sess FROM user_sessions WHERE sid=$1 AND expire > NOW()', [sid]);
      return r.rows[0] ? r.rows[0].sess : null;
    });
  }
  set(sid, sess, cb) {
    const expire = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires) : new Date(Date.now() + 8 * 60 * 60 * 1000);
    this._run(cb || (() => {}), async () => {
      await this.db.query(
        `INSERT INTO user_sessions (sid, sess, expire) VALUES ($1,$2,$3)
         ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`,
        [sid, JSON.stringify(sess), expire]
      );
    });
  }
  touch(sid, sess, cb) {
    const expire = sess.cookie && sess.cookie.expires ? new Date(sess.cookie.expires) : new Date(Date.now() + 8 * 60 * 60 * 1000);
    this._run(cb || (() => {}), async () => {
      await this.db.query('UPDATE user_sessions SET expire=$2 WHERE sid=$1', [sid, expire]);
    });
  }
  destroy(sid, cb) {
    this._run(cb || (() => {}), async () => {
      await this.db.query('DELETE FROM user_sessions WHERE sid=$1', [sid]);
    });
  }
}

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(session({
  store: new PgSessionStore(pool),
  secret: process.env.SESSION_SECRET || 'intranet-secret-key-2568',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 8 * 60 * 60 * 1000 }
}));

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST || 'smtp.gmail.com',
  port: process.env.SMTP_PORT || 587,
  secure: false,
  auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
});

// ======== DB INIT ========
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE,
      password TEXT,
      name TEXT,
      dept TEXT,
      role TEXT DEFAULT 'user',
      email TEXT,
      manager_id INTEGER,
      start_date DATE,
      annual_leave_quota INTEGER DEFAULT 6,
      work_schedule VARCHAR(10) DEFAULT 'office'
    );
    CREATE TABLE IF NOT EXISTS posts (
      id SERIAL PRIMARY KEY,
      title TEXT, type TEXT, body TEXT,
      author TEXT, date TEXT, pinned INTEGER DEFAULT 0,
      user_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS events (
      id SERIAL PRIMARY KEY,
      emp_idx INTEGER, date TEXT, type TEXT, note TEXT,
      title TEXT, time_start TEXT, time_end TEXT,
      user_id INTEGER
    );
    ALTER TABLE events ADD COLUMN IF NOT EXISTS title TEXT;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS time_start TEXT;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS time_end TEXT;
    CREATE TABLE IF NOT EXISTS employees (
      id SERIAL PRIMARY KEY,
      name TEXT, dept TEXT, color TEXT
    );
    CREATE TABLE IF NOT EXISTS bookings (
      id SERIAL PRIMARY KEY,
      room_idx INTEGER, date TEXT,
      slot TEXT, name TEXT, purpose TEXT,
      user_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS car_bookings (
      id SERIAL PRIMARY KEY,
      car_idx INTEGER, date TEXT,
      slot TEXT, name TEXT, purpose TEXT,
      user_id INTEGER
    );
    CREATE TABLE IF NOT EXISTS leave_requests (
      id SERIAL PRIMARY KEY,
      leave_no TEXT UNIQUE,
      user_id INTEGER,
      leave_type TEXT,
      start_datetime TIMESTAMP,
      end_datetime TIMESTAMP,
      hours NUMERIC,
      days NUMERIC,
      reason TEXT,
      status TEXT DEFAULT 'pending',
      approver_id INTEGER,
      approved_at TIMESTAMP,
      reject_reason TEXT,
      created_at TIMESTAMP DEFAULT (NOW() AT TIME ZONE 'Asia/Bangkok')
    );
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS user_id INTEGER;
    ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS start_datetime TIMESTAMP;
    ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS end_datetime TIMESTAMP;
    ALTER TABLE leave_requests ADD COLUMN IF NOT EXISTS hours NUMERIC DEFAULT 0;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS work_schedule VARCHAR(10) DEFAULT 'office';
    ALTER TABLE users ADD COLUMN IF NOT EXISTS manager_id INTEGER;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS position TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS tel_ext TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS org_site TEXT;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS org_level INTEGER;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS active_session_id TEXT;
    CREATE TABLE IF NOT EXISTS leave_quotas (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      leave_year INTEGER,
      leave_type TEXT,
      quota NUMERIC DEFAULT 0,
      used_hours NUMERIC DEFAULT 0,
      carried_hours NUMERIC DEFAULT 0,
      UNIQUE(user_id, leave_year, leave_type)
    );
    CREATE TABLE IF NOT EXISTS annual_leave_log (
      id SERIAL PRIMARY KEY,
      user_id INTEGER,
      work_year INTEGER,
      quota_hours NUMERIC,
      granted_at DATE,
      expires_at DATE
    );
    CREATE TABLE IF NOT EXISTS documents (
      id SERIAL PRIMARY KEY,
      original_name TEXT NOT NULL,
      dept TEXT NOT NULL,
      file_data BYTEA NOT NULL,
      file_size INTEGER,
      mime_type TEXT,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
    ALTER TABLE documents ADD COLUMN IF NOT EXISTS title TEXT;

    -- ระบบเช็คอิน-เอาท์ (attendance) สำหรับพนักงานต่างจังหวัด/หลายสาขา
    CREATE TABLE IF NOT EXISTS work_sites (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      lat NUMERIC NOT NULL,
      lng NUMERIC NOT NULL,
      radius_m INTEGER DEFAULT 300,
      created_at TIMESTAMP DEFAULT NOW()
    );
    ALTER TABLE users ADD COLUMN IF NOT EXISTS attendance_site_id INTEGER;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS attendance_tracking BOOLEAN DEFAULT false;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS can_view_leave_report BOOLEAN DEFAULT false;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS birth_date DATE;
    CREATE TABLE IF NOT EXISTS backup_log (
      id SERIAL PRIMARY KEY,
      run_at TIMESTAMP DEFAULT (NOW() AT TIME ZONE 'Asia/Bangkok'),
      trigger TEXT,
      ok BOOLEAN,
      size_kb INTEGER,
      error TEXT
    );
    CREATE TABLE IF NOT EXISTS attendance_logs (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      type TEXT CHECK (type IN ('in','out')),
      logged_at TIMESTAMP DEFAULT (NOW() AT TIME ZONE 'Asia/Bangkok'),
      lat NUMERIC,
      lng NUMERIC,
      distance_m NUMERIC,
      within_radius BOOLEAN,
      site_id INTEGER,
      site_name TEXT,
      photo_data BYTEA,
      mime_type TEXT,
      note TEXT
    );

    -- อนุมัติการลาแบบหลายขั้นตอน: ไล่ตามสาย manager_id ของผู้ยื่นขึ้นไปจนสุดสาย
    -- คำนวณ chain ครั้งเดียวตอนยื่น (เหมือน approver_id เดิม) ไม่ผูก FK ตามสไตล์ schema นี้
    CREATE TABLE IF NOT EXISTS leave_approval_steps (
      id SERIAL PRIMARY KEY,
      leave_request_id INTEGER NOT NULL,
      step_order INTEGER NOT NULL,
      approver_id INTEGER NOT NULL,
      status TEXT DEFAULT 'pending',
      acted_at TIMESTAMP,
      reject_reason TEXT,
      UNIQUE(leave_request_id, step_order)
    );
    -- ประวัติวัน/เวลาที่แต่ละคนทำรายการเกี่ยวกับใบลา (ยื่น/อนุมัติ/ไม่อนุมัติ/แก้ไข/ยกเลิก)
    CREATE TABLE IF NOT EXISTS leave_action_log (
      id SERIAL PRIMARY KEY,
      leave_request_id INTEGER NOT NULL,
      actor_id INTEGER,
      action TEXT,
      step_order INTEGER,
      acted_at TIMESTAMP DEFAULT (NOW() AT TIME ZONE 'Asia/Bangkok')
    );
    -- NOW() คืนเวลา UTC ของ DB server ไม่ใช่เวลาไทย ต้องแปลงก่อนเก็บเสมอ (เหมือน logged_at ของ attendance_logs ด้านบน)
    -- มิฉะนั้นค่าที่ parse เป็น raw string (ดูคอมเมนต์ที่ types.setTypeParser ด้านบนไฟล์) จะโดนแสดงผลเป็นเวลาไทยตรงๆ ทั้งที่จริงคือ UTC ทำให้ช้ากว่าจริง 7 ชม.
    ALTER TABLE leave_requests ALTER COLUMN created_at SET DEFAULT (NOW() AT TIME ZONE 'Asia/Bangkok');
    ALTER TABLE leave_action_log ALTER COLUMN acted_at SET DEFAULT (NOW() AT TIME ZONE 'Asia/Bangkok');
  `);

  // ใบลาที่ยื่นก่อน deploy ฟีเจอร์นี้ (ยัง pending) จะยังไม่มีแถวใน leave_approval_steps —
  // สร้าง chain 1 ขั้นให้จาก approver_id เดิม เพื่อให้ยังอนุมัติต่อได้ปกติ (idempotent, รันได้ทุกครั้งที่ start)
  await pool.query(`
    INSERT INTO leave_approval_steps (leave_request_id, step_order, approver_id, status)
    SELECT id, 1, approver_id, 'pending' FROM leave_requests
    WHERE status='pending' AND approver_id IS NOT NULL
      AND id NOT IN (SELECT DISTINCT leave_request_id FROM leave_approval_steps)
    ON CONFLICT DO NOTHING;
  `);

  // Seed Admin
  const admin = await pool.query('SELECT id FROM users WHERE username=$1', ['admin']);
  if (admin.rows.length === 0) {
    const hash = bcrypt.hashSync('admin1234', 10);
    await pool.query(
      'INSERT INTO users (username,password,name,dept,role,email,start_date) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      ['admin', hash, 'ผู้ดูแลระบบ', 'IT', 'admin', 'admin@earth-th.com', '2020-01-01']
    );
  }
  const emp = await pool.query('SELECT COUNT(*) FROM employees');
  if (parseInt(emp.rows[0].count) === 0) {
    await pool.query(`INSERT INTO employees (name,dept,color) VALUES
      ('สมชาย ใจดี','IT','#1D9E75'),
      ('สมหญิง รักงาน','HR','#185FA5'),
      ('วิชัย เก่งมาก','Finance','#993C1D'),
      ('นิดา สวยงาม','Marketing','#993556'),
      ('ประยุทธ์ ตั้งใจ','Sales','#534AB7')`);
  }
  const post = await pool.query('SELECT COUNT(*) FROM posts');
  if (parseInt(post.rows[0].count) === 0) {
    await pool.query(
      'INSERT INTO posts (title,type,body,author,date,pinned,user_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      ['ยินดีต้อนรับสู่ระบบ Intranet EARTH (THAILAND)','announce','ระบบ Intranet พร้อมใช้งานแล้วครับ','ผู้ดูแลระบบ',new Date().toLocaleDateString('th-TH'),1,1]
    );
  }
  console.log('Database initialized');
}
// ตารางกลุ่มอื่น (webboard/calendar/KB/CSR) อ้างอิง users จึงต้องรอ initDB เสร็จก่อน (ไม่งั้น DB ว่างครั้งแรกจะ error)
const dbReady = initDB().catch(console.error);

// ======== LEAVE HELPERS ========

// ตารางเวลาทำงาน 2 แบบ
const SCHEDULES = {
  office:  { start:{h:8,m:30}, end:{h:17,m:40}, breakS:{h:12,m:0}, breakE:{h:13,m:0}, hpd: 8 + 10/60 },
  factory: { start:{h:8,m:0},  end:{h:17,m:0},  breakS:{h:12,m:0}, breakE:{h:13,m:0}, hpd: 8.0 }
};

// ระยะทางระหว่างพิกัด 2 จุด (เมตร) — ใช้เช็คว่าพนักงานเช็คอินอยู่ในรัศมีสาขาที่สังกัดหรือไม่
function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// วันที่ปัจจุบันตามเวลาไทย (UTC+7) แบบ YYYY-MM-DD — ใช้ Date.now() + offset เป็น ms ล้วนๆ ไม่พึ่ง
// Date.prototype.getHours()/toLocaleString ที่ผลลัพธ์ขึ้นกับ timezone ของ Node process (ไม่แน่นอนบน Railway)
function thaiTodayStr() {
  return new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
// "YYYY-MM-DDTHH:MM:SS" (ตัวเลขเป็นเวลาไทยอยู่แล้ว จาก to_char ของ Postgres) -> นาทีนับจากเที่ยงคืน
function hhmmToMinutes(isoLikeStr) {
  return parseInt(isoLikeStr.slice(11, 13), 10) * 60 + parseInt(isoLikeStr.slice(14, 16), 10);
}
// แปลงตัวเลขเวลาไทย (string) เป็น Date ผ่าน Date.UTC() เพื่อการลบหาระยะเวลาที่แม่นยำ
// โดยไม่สนใจ timezone ของ Node process เลย (ใช้แค่ผลต่างของค่า ไม่ได้อ้างอิงเวลาโลกจริง)
function parseThaiLocalAsUTC(isoLikeStr) {
  const [datePart, timePart] = isoLikeStr.split('T');
  const [y, mo, d] = datePart.split('-').map(Number);
  const [h, mi, s] = timePart.split(':').map(Number);
  return new Date(Date.UTC(y, mo - 1, d, h, mi, s || 0));
}

// ค่าเริ่มต้น (backward compat)
const WORK_HOURS_PER_DAY = SCHEDULES.office.hpd;
const WORK_START  = SCHEDULES.office.start;
const WORK_END    = SCHEDULES.office.end;
const BREAK_START = SCHEDULES.office.breakS;
const BREAK_END   = SCHEDULES.office.breakE;
const MIN_LEAVE_HOURS = 0.5; // 30 นาที

// คำนวณชั่วโมงทำงานจริง (หักพักเที่ยง)
function calcWorkHours(startDT, endDT, scheduleKey) {
  const sch = SCHEDULES[scheduleKey] || SCHEDULES.office;
  const s = new Date(startDT);
  const e = new Date(endDT);
  if (e <= s) return 0;

  let totalHours = 0;
  const cur = new Date(s);

  while (cur < e) {
    const dayEnd = new Date(cur);
    dayEnd.setHours(sch.end.h, sch.end.m, 0, 0);
    const dayStart = new Date(cur);
    dayStart.setHours(sch.start.h, sch.start.m, 0, 0);
    const breakS = new Date(cur);
    breakS.setHours(sch.breakS.h, sch.breakS.m, 0, 0);
    const breakE = new Date(cur);
    breakE.setHours(sch.breakE.h, sch.breakE.m, 0, 0);

    const segStart = cur < dayStart ? dayStart : cur;
    const segEnd   = e < dayEnd ? e : dayEnd;

    if (segEnd > segStart) {
      let hrs = (segEnd - segStart) / 3600000;
      // หักพักเที่ยง
      const overlapStart = segStart < breakS ? breakS : segStart;
      const overlapEnd   = segEnd > breakE ? breakE : segEnd;
      if (overlapEnd > overlapStart) {
        hrs -= (overlapEnd - overlapStart) / 3600000;
      }
      totalHours += Math.max(0, hrs);
    }

    // ไปวันถัดไป
    cur.setDate(cur.getDate() + 1);
    cur.setHours(sch.start.h, sch.start.m, 0, 0);
    if (cur.getDay() === 0) cur.setDate(cur.getDate() + 1); // ข้ามอาทิตย์
    if (cur.getDay() === 6) cur.setDate(cur.getDate() + 2); // ข้ามเสาร์
  }

  return Math.round(totalHours * 100) / 100;
}

// คำนวณ quota พักร้อน (ชั่วโมง) ตามอายุงาน
function calcAnnualQuotaHours(workYears) {
  let days = 0;
  if (workYears >= 11) days = 12;
  else if (workYears >= 10) days = 10;
  else if (workYears >= 6)  days = 9;
  else if (workYears >= 3)  days = 8;
  else if (workYears >= 2)  days = 7;
  else if (workYears >= 1)  days = 6;
  else days = 0;
  return days * WORK_HOURS_PER_DAY;
}

// คำนวณอายุงาน (ปี) ณ วันที่ระบุ
function calcWorkYears(startDate, atDate) {
  const s = new Date(startDate);
  const a = new Date(atDate);
  let years = a.getFullYear() - s.getFullYear();
  const m = a.getMonth() - s.getMonth();
  if (m < 0 || (m === 0 && a.getDate() < s.getDate())) years--;
  return Math.max(0, years);
}

// Grant annual leave quota เมื่อครบปีทำงาน
async function grantAnnualLeaveIfDue(userId) {
  const userR = await pool.query('SELECT * FROM users WHERE id=$1', [userId]);
  const user = userR.rows[0];
  if (!user || !user.start_date) return;

  const today = new Date();
  const startDate = new Date(user.start_date);
  const workYears = calcWorkYears(startDate, today);
  if (workYears < 1) return;

  // ตรวจว่า grant ปีนี้แล้วหรือยัง
  const alreadyGranted = await pool.query(
    'SELECT id FROM annual_leave_log WHERE user_id=$1 AND work_year=$2',
    [userId, workYears]
  );
  if (alreadyGranted.rows.length > 0) return;

  const quotaHours = calcAnnualQuotaHours(workYears);
  const grantedAt = new Date(startDate);
  grantedAt.setFullYear(startDate.getFullYear() + workYears);

  // วันหมดอายุ = วันเข้างาน + (workYears + 2) ปี
  const expiresAt = new Date(startDate);
  expiresAt.setFullYear(startDate.getFullYear() + workYears + 2);

  const leaveYear = grantedAt.getFullYear();

  await pool.query(
    'INSERT INTO annual_leave_log (user_id,work_year,quota_hours,granted_at,expires_at) VALUES ($1,$2,$3,$4,$5)',
    [userId, workYears, quotaHours, grantedAt, expiresAt]
  );

  // เพิ่ม quota ใน leave_quotas
  await pool.query(`
    INSERT INTO leave_quotas (user_id,leave_year,leave_type,quota,used_hours,carried_hours)
    VALUES ($1,$2,'annual',$3,0,0)
    ON CONFLICT (user_id,leave_year,leave_type)
    DO UPDATE SET quota = leave_quotas.quota + $3
  `, [userId, leaveYear, quotaHours]);

  // ตัด quota ที่หมดอายุ (ปีแรกถูกตัดเมื่อขึ้นปีที่ 3)
  if (workYears >= 3) {
    const expiredWorkYear = workYears - 2;
    const expiredLog = await pool.query(
      'SELECT * FROM annual_leave_log WHERE user_id=$1 AND work_year=$2',
      [userId, expiredWorkYear]
    );
    if (expiredLog.rows[0]) {
      const expiredLeaveYear = new Date(expiredLog.rows[0].granted_at).getFullYear();
      // ดึง quota ที่ยังเหลือของปีที่หมดอายุ
      const oldQ = await pool.query(
        'SELECT * FROM leave_quotas WHERE user_id=$1 AND leave_year=$2 AND leave_type=$3',
        [userId, expiredLeaveYear, 'annual']
      );
      if (oldQ.rows[0]) {
        const remaining = parseFloat(oldQ.rows[0].quota) - parseFloat(oldQ.rows[0].used_hours);
        if (remaining > 0) {
          // ตัดออก (set quota = used เพื่อให้ remaining = 0)
          await pool.query(
            'UPDATE leave_quotas SET quota=used_hours WHERE user_id=$1 AND leave_year=$2 AND leave_type=$3',
            [userId, expiredLeaveYear, 'annual']
          );
          console.log(`Expired annual leave for user ${userId} work_year ${expiredWorkYear}: ${remaining} hrs forfeited`);
        }
      }
    }
  }
}

// ดึง quota รวม annual leave (รวมทุกปีที่ยังไม่หมดอายุ)
async function getAnnualLeaveBalance(userId) {
  const today = new Date();
  const r = await pool.query(
    'SELECT * FROM leave_quotas WHERE user_id=$1 AND leave_type=$2 ORDER BY leave_year',
    [userId, 'annual']
  );
  let totalQuota = 0, totalUsed = 0;
  for (const row of r.rows) {
    totalQuota += parseFloat(row.quota);
    totalUsed  += parseFloat(row.used_hours);
  }
  return { quota: totalQuota, used: totalUsed, remaining: totalQuota - totalUsed };
}

const LEAVE_TYPES = {
  sick:             { name: 'ลาป่วย',               quota_days: 30,  paid: true  },
  annual:           { name: 'ลาพักร้อน',             quota_days: 0,   paid: true  },
  personal:         { name: 'ลากิจจำเป็น',           quota_days: 5,   paid: true  },
  personal_special: { name: 'ลากิจพิเศษ',            quota_days: 7,   paid: false },
  maternity:        { name: 'ลาคลอด',                quota_days: 60,  paid: true  },
  ordain:           { name: 'ลาบวช',                 quota_days: 15,  paid: true  },
  military:         { name: 'ลาราชการทหาร',          quota_days: 60,  paid: true  },
  marriage:         { name: 'ลาสมรส',                quota_days: 7,   paid: true  },
  work_injury:      { name: 'ลาป่วยเนื่องจากงาน',   quota_days: 30,  paid: true  },
  unpaid:           { name: 'ลาตัดเงิน',             quota_days: 30,  paid: false }
};

async function generateLeaveNo() {
  const year = new Date().getFullYear();
  const prefix = `LV${year}`;
  // MAX(เลขที่มีอยู่)+1 แทน COUNT(*) เพราะ COUNT จะนับใหม่ต่ำกว่าเดิมถ้ามีใบลาปีนี้ถูกลบไปก่อนหน้า
  // ทำให้เลขที่สร้างซ้ำกับใบลาที่ยังอยู่ในระบบ (ชน unique constraint)
  const r = await pool.query(
    `SELECT COALESCE(MAX(SUBSTRING(leave_no FROM LENGTH($1)+1)::INT), 0) AS maxnum
     FROM leave_requests WHERE leave_no LIKE $1 || '%'`,
    [prefix]
  );
  const next = parseInt(r.rows[0].maxnum, 10) + 1;
  return `${prefix}${String(next).padStart(4,'0')}`;
}

// แปลง TIMESTAMP naive string (เวลาไทยตรงๆ อยู่แล้ว เพราะ types.setTypeParser คืนมาเป็น string ดิบ) เป็นวัน/เดือน/ปี พ.ศ. + เวลา
// ห้ามพึ่ง `new Date(str)` แล้วค่อย format ด้วย timeZone:'Asia/Bangkok' เด็ดขาดในโค้ดฝั่ง server — เพราะ server (Railway) รันเป็น UTC,
// new Date() จะตีความ digits ที่เป็นเวลาไทยอยู่แล้วว่าเป็น UTC แล้วพอ format แบบระบุ timeZone ก็จะยิ่งบวกเวลาไทยซ้ำเข้าไปอีก 7 ชม.
// (ฝั่ง browser ไม่มีปัญหานี้เพราะเครื่อง user ตั้งเขตเวลาไทยอยู่แล้ว จึงยังใช้ new Date()+toLocaleString แบบเดิมได้ปกติ)
function fmtThaiDateTime(str) {
  if (!str) return { date: '-', time: '-' };
  const m = String(str).match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return { date: '-', time: '-' };
  const [, y, mo, d, h, mi] = m;
  return { date: `${parseInt(d, 10)}/${parseInt(mo, 10)}/${parseInt(y, 10) + 543}`, time: `${h}:${mi}` };
}

// ไล่สาย manager_id ของผู้ยื่นขึ้นไปเรื่อยๆ จนไม่มีหัวหน้าอีกต่อไป = ลำดับผู้อนุมัติทั้งหมด (ใกล้สุด -> ไกลสุด)
// ถ้าไม่มีหัวหน้าเลยตั้งแต่แรก (เช่น Director) fallback เป็น admin id ต่ำสุด (เหมือนพฤติกรรมเดิมของระบบ)
async function buildApprovalChain(userId) {
  const chain = [];
  const seen = new Set([userId]);
  const userR = await pool.query('SELECT dept FROM users WHERE id=$1', [userId]);
  const dept = userR.rows[0]?.dept;
  let currentId = userId;
  while (true) {
    const r = await pool.query('SELECT manager_id FROM users WHERE id=$1', [currentId]);
    const managerId = r.rows[0]?.manager_id;
    if (!managerId || seen.has(managerId)) break;
    // ไต่เฉพาะสายภายในแผนกเดียวกับผู้ยื่น ("ในฝ่ายนั้น" ตามที่ระบุไว้ในเงื่อนไข) — พอออกนอกแผนก
    // (เช่น หัวหน้าแผนกรายงานตรงกับผู้บริหารข้ามแผนก) ให้หยุดที่คนสุดท้ายในแผนกเป็นขั้นสุดท้าย
    const mgrR = await pool.query('SELECT dept FROM users WHERE id=$1', [managerId]);
    if (mgrR.rows[0]?.dept !== dept) break;
    chain.push(managerId);
    seen.add(managerId);
    currentId = managerId;
  }
  if (chain.length === 0) {
    const adminR = await pool.query("SELECT id FROM users WHERE role='admin' ORDER BY id LIMIT 1");
    if (adminR.rows.length > 0) chain.push(adminR.rows[0].id);
  }
  return chain;
}

// อีเมลแจ้งผู้อนุมัติว่ามีใบลารอพิจารณา — ใช้ทั้งตอนยื่นใบลาใหม่ และตอนไต่ไปขั้นถัดไป
async function sendLeaveApprovalEmail(approver, user, leave) {
  if (!approver || !approver.email || !process.env.SMTP_USER) return;
  const info = LEAVE_TYPES[leave.leave_type];
  await transporter.sendMail({
    from: process.env.SMTP_USER,
    to: approver.email,
    subject: `[ใบลา] ${user.name} ขอ${info.name} ${parseFloat(leave.hours).toFixed(2)} ชม. (${parseFloat(leave.days).toFixed(2)} วัน)`,
    html: `
      <h3>มีคำขอลาใหม่รอการอนุมัติ</h3>
      <table style="border-collapse:collapse;width:100%">
        <tr><td style="padding:6px;font-weight:bold">ผู้ขอลา</td><td>${user.name} (${user.dept})</td></tr>
        <tr><td style="padding:6px;font-weight:bold">ประเภท</td><td>${info.name}</td></tr>
        <tr><td style="padding:6px;font-weight:bold">เริ่ม</td><td>${new Date(leave.start_datetime).toLocaleString('th-TH')}</td></tr>
        <tr><td style="padding:6px;font-weight:bold">สิ้นสุด</td><td>${new Date(leave.end_datetime).toLocaleString('th-TH')}</td></tr>
        <tr><td style="padding:6px;font-weight:bold">จำนวน</td><td>${parseFloat(leave.hours).toFixed(2)} ชม. (${parseFloat(leave.days).toFixed(2)} วัน)</td></tr>
        <tr><td style="padding:6px;font-weight:bold">เหตุผล</td><td>${leave.reason||'-'}</td></tr>
      </table>
      <p style="margin-top:16px">กรุณาเข้าระบบเพื่ออนุมัติ</p>
    `
  }).catch(e => console.log('Email error:', e.message));
}

// ======== MIDDLEWARE ========
function requireLogin(req, res, next) {
  if (req.session && req.session.user) return next();
  res.status(401).json({ error: 'กรุณาเข้าสู่ระบบ' });
}
function requireAdmin(req, res, next) {
  if (req.session && req.session.user && req.session.user.role === 'admin') return next();
  res.status(403).json({ error: 'เฉพาะ Admin เท่านั้น' });
}
// เข้าดูรายงานการลาได้ถ้าเป็น admin หรือถูก admin เปิดสิทธิ์ can_view_leave_report ไว้ให้เป็นรายคน
// (สิทธิ์แคบกว่า admin เต็มรูปแบบ — ไม่ได้จัดการผู้ใช้/ระบบได้ แค่ดู/export รายงานการลา)
async function requireLeaveReportAccess(req, res, next) {
  if (!req.session || !req.session.user) return res.status(401).json({ error: 'กรุณาเข้าสู่ระบบ' });
  if (req.session.user.role === 'admin') return next();
  const r = await pool.query('SELECT can_view_leave_report FROM users WHERE id=$1', [req.session.user.id]);
  if (r.rows[0]?.can_view_leave_report) return next();
  res.status(403).json({ error: 'ไม่มีสิทธิ์เข้าถึงรายงานการลา' });
}

// ======== AUTH ========
app.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
function isSessionAlive(store, sid) {
  return new Promise(resolve => {
    store.get(sid, (err, sess) => resolve(!err && !!sess));
  });
}
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  const result = await pool.query('SELECT * FROM users WHERE username=$1', [username]);
  const user = result.rows[0];
  if (!user || !bcrypt.compareSync(password, user.password))
    return res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง' });

  if (user.active_session_id && user.active_session_id !== req.sessionID) {
    const stillActive = await isSessionAlive(req.sessionStore, user.active_session_id);
    if (stillActive) {
      return res.status(409).json({ error: 'บัญชีนี้กำลังเข้าสู่ระบบอยู่ที่อีกเครื่องหนึ่ง กรุณาออกจากระบบเครื่องเดิมก่อน' });
    }
  }

  req.session.user = { id: user.id, username: user.username, name: user.name, dept: user.dept, role: user.role, email: user.email, work_schedule: user.work_schedule || 'office' };
  await pool.query('UPDATE users SET active_session_id=$1 WHERE id=$2', [req.sessionID, user.id]);
  res.json({ ok: true, user: req.session.user });
});
app.post('/api/logout', async (req, res) => {
  const uid = req.session.user && req.session.user.id;
  if (uid) await pool.query('UPDATE users SET active_session_id=NULL WHERE id=$1 AND active_session_id=$2', [uid, req.sessionID]);
  req.session.destroy(() => res.json({ ok: true }));
});
// เปลี่ยนรหัสผ่านด้วยตนเองจากหน้า login (ไม่ต้อง login ก่อน — ยืนยันตัวตนด้วย username + รหัสผ่านเดิม)
app.post('/api/change-password', async (req, res) => {
  const { username, old_password, new_password } = req.body;
  if (!username || !old_password || !new_password)
    return res.status(400).json({ error: 'กรุณากรอกข้อมูลให้ครบ' });
  if (String(new_password).length < 6)
    return res.status(400).json({ error: 'รหัสผ่านใหม่ต้องมีอย่างน้อย 6 ตัวอักษร' });
  const result = await pool.query('SELECT * FROM users WHERE username=$1', [username]);
  const user = result.rows[0];
  if (!user || !bcrypt.compareSync(old_password, user.password))
    return res.status(401).json({ error: 'ชื่อผู้ใช้หรือรหัสผ่านเดิมไม่ถูกต้อง' });
  const hash = bcrypt.hashSync(String(new_password), 10);
  await pool.query('UPDATE users SET password=$1 WHERE id=$2', [hash, user.id]);
  res.json({ ok: true });
});
app.get('/api/me', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'ไม่ได้เข้าสู่ระบบ' });
  try {
    const r = await pool.query('SELECT COUNT(*) FROM users WHERE manager_id=$1', [req.session.user.id]);
    const is_manager = parseInt(r.rows[0].count) > 0;
    // query สดทุกครั้งเพราะ admin อาจเพิ่งเปิด/ปิด attendance_tracking/can_view_leave_report ระหว่างที่ session ยังอยู่
    const att = await pool.query('SELECT attendance_tracking, attendance_site_id, can_view_leave_report FROM users WHERE id=$1', [req.session.user.id]);
    res.json({ ...req.session.user, is_manager, attendance_tracking: att.rows[0]?.attendance_tracking || false, attendance_site_id: att.rows[0]?.attendance_site_id || null, can_view_leave_report: att.rows[0]?.can_view_leave_report || false });
  } catch(e) {
    res.json(req.session.user);
  }
});

app.use((req, res, next) => {
  if (req.path === '/login' || req.path.startsWith('/api/')) return next();
  if (/\.(js|css|png|jpe?g|gif|svg|webp|ico|woff2?|ttf)$/i.test(req.path)) return next();
  if (!req.session.user) return res.redirect('/login');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ======== API USERS ========
app.get('/api/users', requireLogin, requireAdmin, async (req, res) => {
  const r = await pool.query("SELECT id,username,name,dept,role,email,manager_id,start_date,to_char(birth_date,'YYYY-MM-DD') AS birth_date,annual_leave_quota,position,tel_ext,org_site,org_level,active_session_id,attendance_tracking,attendance_site_id,can_view_leave_report FROM users ORDER BY id");
  res.json(r.rows);
});
// เปิด/ปิดสิทธิ์ดูรายงานการลาให้ user รายคน (ไม่ใช่ admin เต็มรูปแบบ แค่ดู/export รายงานการลาได้)
app.put('/api/users/:id/leave-report-access', requireLogin, requireAdmin, async (req, res) => {
  await pool.query('UPDATE users SET can_view_leave_report=$1 WHERE id=$2', [!!req.body.can_view_leave_report, req.params.id]);
  res.json({ ok: true });
});
// เปิด/ปิดการเช็คอิน-เอาท์ให้ user รายคน + ผูกสาขาที่สังกัด
app.put('/api/users/:id/attendance', requireLogin, requireAdmin, async (req, res) => {
  const { attendance_tracking, attendance_site_id } = req.body;
  await pool.query('UPDATE users SET attendance_tracking=$1, attendance_site_id=$2 WHERE id=$3', [!!attendance_tracking, attendance_site_id || null, req.params.id]);
  res.json({ ok: true });
});
// เคลียร์ session ค้างของ user (บังคับออกจากระบบเครื่องเดิม เพื่อให้ login ที่อื่นได้ทันที)
app.put('/api/users/:id/force-logout', requireLogin, requireAdmin, async (req, res) => {
  const r = await pool.query('SELECT active_session_id FROM users WHERE id=$1', [req.params.id]);
  const sid = r.rows[0]?.active_session_id;
  if (sid) await new Promise(resolve => req.sessionStore.destroy(sid, () => resolve()));
  await pool.query('UPDATE users SET active_session_id=NULL WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});
app.post('/api/users', requireLogin, requireAdmin, async (req, res) => {
  const { username, password, name, dept, role, email, manager_id, start_date, birth_date, annual_leave_quota, work_schedule, position, tel_ext, org_site, org_level } = req.body;
  if (!username || !password || !name) return res.status(400).json({ error: 'กรอกข้อมูลให้ครบ' });
  const exists = await pool.query('SELECT id FROM users WHERE username=$1', [username]);
  if (exists.rows.length > 0) return res.status(409).json({ error: 'ชื่อผู้ใช้นี้มีแล้ว' });
  const hash = bcrypt.hashSync(password, 10);
  await pool.query(
    'INSERT INTO users (username,password,name,dept,role,email,manager_id,start_date,birth_date,annual_leave_quota,work_schedule,position,tel_ext,org_site,org_level) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)',
    [username, hash, name, dept, role||'user', (email||'').trim()||null, manager_id||null, start_date||null, birth_date||null, annual_leave_quota||6, work_schedule||'office', position||null, tel_ext||null, org_site||null, org_level||null]
  );
  res.json({ ok: true });
});
app.delete('/api/users/:id', requireLogin, requireAdmin, async (req, res) => {
  if (parseInt(req.params.id) === req.session.user.id) return res.status(400).json({ error: 'ไม่สามารถลบตัวเองได้' });
  await pool.query('DELETE FROM users WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});
app.put('/api/users/:id/password', requireLogin, requireAdmin, async (req, res) => {
  const hash = bcrypt.hashSync(req.body.password, 10);
  await pool.query('UPDATE users SET password=$1 WHERE id=$2', [hash, req.params.id]);
  res.json({ ok: true });
});
app.put('/api/users/:id', requireLogin, requireAdmin, async (req, res) => {
  const { name, dept, role, email, manager_id, start_date, birth_date, annual_leave_quota, position, tel_ext, org_site, org_level } = req.body;
  await pool.query(
    'UPDATE users SET name=$1,dept=$2,role=$3,email=$4,manager_id=$5,start_date=$6,annual_leave_quota=$7,position=$8,tel_ext=$9,org_site=$10,org_level=$11,birth_date=$12 WHERE id=$13',
    [name, dept, role, (email||'').trim()||null, manager_id||null, start_date||null, annual_leave_quota||6, position||null, tel_ext||null, org_site||null, org_level||null, birth_date||null, req.params.id]
  );
  res.json({ ok: true });
});

// แก้ "รหัสหัวหน้า" (manager_id) ทีละคน — ใช้กับหน้าแก้ไขสายอนุมัติแบบลากวาง
// ไม่แตะฟิลด์อื่นของ user เลย (ต่างจาก PUT /api/users/:id ที่ทับทั้งแถว) และกันการวนซ้ำ (ตั้งหัวหน้าเป็นลูกน้องตัวเอง) ฝั่ง server
app.put('/api/users/:id/manager', requireLogin, requireAdmin, async (req, res) => {
  try {
    const targetId = parseInt(req.params.id);
    const raw = req.body.manager_id;
    const managerId = (raw === null || raw === '' || raw === undefined) ? null : parseInt(raw);
    if (managerId === targetId) return res.status(400).json({ error: 'ตั้งตัวเองเป็นหัวหน้าตัวเองไม่ได้' });

    if (managerId !== null) {
      let cur = managerId;
      const guard = new Set();
      while (cur !== null) {
        if (cur === targetId) return res.status(400).json({ error: 'ทำให้เกิดการวนซ้ำ (หัวหน้าที่เลือกอยู่ใต้คนนี้อยู่แล้ว) ไม่สามารถตั้งค่านี้ได้' });
        if (guard.has(cur)) break;
        guard.add(cur);
        const r = await pool.query('SELECT manager_id FROM users WHERE id=$1', [cur]);
        cur = r.rows[0]?.manager_id ?? null;
      }
    }

    await pool.query('UPDATE users SET manager_id=$1 WHERE id=$2', [managerId, targetId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ======== API POSTS ========
app.get('/api/posts', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT * FROM posts ORDER BY pinned DESC, id DESC');
  res.json(r.rows);
});
app.post('/api/posts', requireLogin, async (req, res) => {
  const { title, type, body, pinned } = req.body;
  const u = req.session.user;
  await pool.query(
    'INSERT INTO posts (title,type,body,author,date,pinned,user_id) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [title, type, body, `${u.name} (${u.dept})`, new Date().toLocaleDateString('th-TH'), pinned?1:0, u.id]
  );
  res.json({ ok: true });
});
app.delete('/api/posts/:id', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT * FROM posts WHERE id=$1', [req.params.id]);
  const post = r.rows[0];
  if (!post) return res.status(404).json({ error: 'ไม่พบ' });
  if (post.user_id !== req.session.user.id && req.session.user.role !== 'admin')
    return res.status(403).json({ error: 'ไม่มีสิทธิ์ลบ' });
  await pool.query('DELETE FROM posts WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ======== API EMPLOYEES ========
app.get('/api/employees', requireLogin, async (req, res) => {
  const r = await pool.query(`
    SELECT id, name, dept,
      CASE dept
        WHEN 'IT' THEN '#1D9E75' WHEN 'HR' THEN '#185FA5'
        WHEN 'Finance' THEN '#993C1D' WHEN 'Marketing' THEN '#993556'
        WHEN 'Sales' THEN '#534AB7' ELSE '#888888'
      END as color
    FROM users WHERE role != 'admin' ORDER BY name
  `);
  res.json(r.rows);
});

// ======== API ORG CHART ========
app.get('/api/org-chart', requireLogin, async (req, res) => {
  const r = await pool.query(`
    SELECT id, name, dept, position, tel_ext, org_site, org_level, manager_id, email
    FROM users WHERE role != 'admin' ORDER BY name
  `);
  res.json(r.rows);
});

// ======== API EVENTS ========
app.get('/api/events', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT * FROM events');
  res.json(r.rows);
});
app.post('/api/events', requireLogin, async (req, res) => {
  const { emp_idx, date, type, note, title, time_start, time_end } = req.body;
  await pool.query(
    'INSERT INTO events (emp_idx,date,type,note,title,time_start,time_end,user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
    [emp_idx, date, type, note||'', title||'', time_start||'', time_end||'', req.session.user.id]
  );
  res.json({ ok: true });
});
app.delete('/api/events/:id', requireLogin, async (req, res) => {
  await pool.query('DELETE FROM events WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ======== API BOOKINGS ========
app.get('/api/bookings', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT * FROM bookings');
  res.json(r.rows);
});
app.post('/api/bookings', requireLogin, async (req, res) => {
  const { room_idx, date, slot, name, purpose } = req.body;

  const [newStart, newEnd] = slot.split('-');
  const existing = await pool.query(
    `SELECT id FROM bookings WHERE room_idx=$1 AND date=$2
     AND SPLIT_PART(slot,'-',1) < $4 AND SPLIT_PART(slot,'-',2) > $3`,
    [room_idx, date, newStart, newEnd]
  );
  if (existing.rows.length > 0) return res.status(409).json({ error: 'ช่วงเวลานี้ทับซ้อนกับการจองที่มีอยู่' });
  await pool.query(
    'INSERT INTO bookings (room_idx,date,slot,name,purpose,user_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [room_idx, date, slot, name, purpose, req.session.user.id]
  );
  res.json({ ok: true });
});
app.delete('/api/bookings/:id', requireLogin, async (req, res) => {
  await pool.query('DELETE FROM bookings WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ======== API FUEL PRICES (ราคาน้ำมันรายวัน) ========
// ดึงจาก API สาธารณะ api.chnwt.dev (รวมราคาหน้าปั๊ม กทม.และปริมณฑล ของหลายแบรนด์) เก็บแคช 30 นาที
// ถ้าดึงใหม่ไม่ได้จะใช้ข้อมูลเดิมที่มีอยู่ (stale:true) — ไม่ส่งข้อมูลผู้ใช้ออกไปกับคำขอนี้
const FUEL_API_URL = 'https://api.chnwt.dev/thai-oil-api/latest';
const FUEL_TTL_MS = 30 * 60 * 1000;
const FUEL_BRAND_LABELS = {
  ptt: 'ปตท. (PTT)', bcp: 'บางจาก', shell: 'เชลล์', caltex: 'คาลเท็กซ์',
  irpc: 'IRPC', pt: 'PT', pure: 'เพียว', susco: 'ซัสโก้', susco_dealers: 'ซัสโก้ (ดีลเลอร์)'
};
let fuelCache = { data: null, ts: 0 };
async function loadFuelPrices() {
  const r = await fetch(FUEL_API_URL, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'intranet-fuel-widget' } });
  if (!r.ok) throw new Error('fuel api http ' + r.status);
  const j = await r.json();
  const resp = j && j.response;
  if (!resp || !resp.stations) throw new Error('fuel api: unexpected format');
  const stations = [];
  for (const [key, st] of Object.entries(resp.stations)) {
    if (key === 'susco_dealers') continue; // ซ้ำกับซัสโก้
    const items = Object.values(st || {})
      .filter(i => i && i.name && i.price !== '' && !isNaN(parseFloat(i.price)))
      .map(i => ({ name: i.name, price: parseFloat(i.price) }));
    if (items.length >= 3) stations.push({ key, label: FUEL_BRAND_LABELS[key] || key, items }); // ซ่อนแบรนด์ที่ข้อมูลไม่ครบ
  }
  if (!stations.length) throw new Error('fuel api: no stations');
  return { date: resp.date || null, note: resp.note || null, stations, fetched_at: new Date().toISOString() };
}
app.get('/api/fuel-prices', requireLogin, async (req, res) => {
  if (fuelCache.data && Date.now() - fuelCache.ts < FUEL_TTL_MS) return res.json(fuelCache.data);
  try {
    fuelCache = { data: await loadFuelPrices(), ts: Date.now() };
    res.json(fuelCache.data);
  } catch (e) {
    console.error('Fuel price fetch error:', e.message);
    if (fuelCache.data) return res.json({ ...fuelCache.data, stale: true });
    res.status(502).json({ error: 'ดึงราคาน้ำมันไม่สำเร็จ กรุณาลองใหม่ภายหลัง' });
  }
});

// ======== API GOLD / FX (การ์ดราคาทอง และอัตราแลกเปลี่ยน บนหน้าหลัก) ========
// แคชต่อแหล่ง 30 นาที ถ้าดึงใหม่ไม่ได้ใช้ข้อมูลเดิม (stale:true) ไม่ส่งข้อมูลผู้ใช้ออกไป
function cachedMarketEndpoint(loader) {
  let cache = { data: null, ts: 0 };
  return async (req, res) => {
    if (cache.data && Date.now() - cache.ts < FUEL_TTL_MS) return res.json(cache.data);
    try {
      cache = { data: await loader(), ts: Date.now() };
      res.json(cache.data);
    } catch (e) {
      console.error('Market data fetch error:', e.message);
      if (cache.data) return res.json({ ...cache.data, stale: true });
      res.status(502).json({ error: 'ดึงข้อมูลไม่สำเร็จ กรุณาลองใหม่ภายหลัง' });
    }
  };
}
async function fetchJson(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'intranet-market-widget' } });
  if (!r.ok) throw new Error('http ' + r.status + ' ' + url);
  return r.json();
}
app.get('/api/gold-price', requireLogin, cachedMarketEndpoint(async () => {
  const j = await fetchJson('https://api.chnwt.dev/thai-gold-api/latest');
  const p = j && j.response && j.response.price;
  if (!p || !p.gold_bar || !p.gold) throw new Error('gold api: unexpected format');
  return {
    updated: [j.response.update_date, j.response.update_time].filter(Boolean).join(' '),
    items: [
      { name: 'ทองคำแท่ง', buy: p.gold_bar.buy, sell: p.gold_bar.sell },
      { name: 'ทองรูปพรรณ', buy: p.gold.buy, sell: p.gold.sell }
    ]
  };
}));
const FX_CURRENCIES = [
  ['USD', 'สหรัฐอเมริกา'], ['EUR', 'ยูโร'], ['GBP', 'อังกฤษ'], ['JPY', 'ญี่ปุ่น'], ['CNY', 'จีน'],
  ['SGD', 'สิงคโปร์'], ['MYR', 'มาเลเซีย'], ['HKD', 'ฮ่องกง'], ['AUD', 'ออสเตรเลีย'], ['KRW', 'เกาหลีใต้'], ['TWD', 'ไต้หวัน']
];
app.get('/api/fx-rates', requireLogin, cachedMarketEndpoint(async () => {
  const j = await fetchJson('https://open.er-api.com/v6/latest/THB');
  if (!j || j.result !== 'success' || !j.rates) throw new Error('fx api: unexpected format');
  const items = FX_CURRENCIES.filter(([c]) => j.rates[c] > 0).map(([code, name]) => ({ code, name, thb: 1 / j.rates[code] }));
  if (!items.length) throw new Error('fx api: no rates');
  return { updated: j.time_last_update_utc || null, items };
}));

// ======== API CAR BOOKINGS ========
app.get('/api/car-bookings', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT * FROM car_bookings');
  res.json(r.rows);
});
// ห้ามทำรายการจองรถระหว่าง 17:00–06:59 (เวลาไทย) เพราะไม่มีผู้จัดหาคนขับรถให้ — นับจาก "เวลาที่กดจอง" ไม่ใช่เวลาที่ใช้รถ
// admin ยกเว้น (ใช้จองแทนพนักงานที่ติดต่อ HR&GA ได้)
const CAR_AFTER_HOURS_MSG = 'ไม่สามารถจองรถได้ในช่วงเวลา 17:00 – 07:00 น. เนื่องจากไม่มีผู้จัดหาคนขับรถให้ กรุณาติดต่อฝ่าย HR&GA';
function isCarBookingAfterHours() {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const h = parseInt(parts.find(p => p.type === 'hour').value, 10) % 24;
  return h >= 17 || h < 7;
}
function blockCarAfterHours(req, res) {
  if (req.session.user.role !== 'admin' && isCarBookingAfterHours()) {
    res.status(403).json({ error: CAR_AFTER_HOURS_MSG, code: 'after_hours' });
    return true;
  }
  return false;
}
app.post('/api/car-bookings', requireLogin, async (req, res) => {
  if (blockCarAfterHours(req, res)) return;
  const { car_idx, date, slot, name, purpose } = req.body;

  const [newStart, newEnd] = slot.split('-');
  const existing = await pool.query(
    `SELECT id FROM car_bookings WHERE car_idx=$1 AND date=$2
     AND SPLIT_PART(slot,'-',1) < $4 AND SPLIT_PART(slot,'-',2) > $3`,
    [car_idx, date, newStart, newEnd]
  );
  if (existing.rows.length > 0) return res.status(409).json({ error: 'ช่วงเวลานี้ทับซ้อนกับการจองที่มีอยู่' });
  await pool.query(
    'INSERT INTO car_bookings (car_idx,date,slot,name,purpose,user_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [car_idx, date, slot, name, purpose, req.session.user.id]
  );
  res.json({ ok: true });
});
// แก้ไขการจองแบบ update ในที่เดิม (เดิมหน้าเว็บลบแล้วสร้างใหม่ ซึ่งถ้าสร้างใหม่ไม่ผ่านการจองเดิมจะหาย)
app.put('/api/car-bookings/:id', requireLogin, async (req, res) => {
  if (blockCarAfterHours(req, res)) return;
  const { slot, name, purpose } = req.body;
  if (!slot || !/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(slot)) return res.status(400).json({ error: 'รูปแบบเวลาไม่ถูกต้อง' });
  const cur = await pool.query('SELECT car_idx, date FROM car_bookings WHERE id=$1', [req.params.id]);
  if (!cur.rows.length) return res.status(404).json({ error: 'ไม่พบการจองนี้' });
  const [newStart, newEnd] = slot.split('-');
  const clash = await pool.query(
    `SELECT id FROM car_bookings WHERE car_idx=$1 AND date=$2 AND id<>$5
     AND SPLIT_PART(slot,'-',1) < $4 AND SPLIT_PART(slot,'-',2) > $3`,
    [cur.rows[0].car_idx, cur.rows[0].date, newStart, newEnd, req.params.id]
  );
  if (clash.rows.length > 0) return res.status(409).json({ error: 'ช่วงเวลานี้ทับซ้อนกับการจองที่มีอยู่' });
  await pool.query('UPDATE car_bookings SET slot=$1, name=$2, purpose=$3 WHERE id=$4', [slot, name, purpose, req.params.id]);
  res.json({ ok: true });
});
app.delete('/api/car-bookings/:id', requireLogin, async (req, res) => {
  await pool.query('DELETE FROM car_bookings WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ======== API LEAVE ========

// ดึง quota ทั้งหมดของ user
app.get('/api/leave/quota/:userId', requireLogin, async (req, res) => {
  try {
    const userId = parseInt(req.params.userId);
    // Grant annual leave ถ้าครบปีแล้ว
    await grantAnnualLeaveIfDue(userId);

    const userR = await pool.query('SELECT * FROM users WHERE id=$1', [userId]);
    const user = userR.rows[0];
    if (!user) return res.status(404).json({ error: 'ไม่พบผู้ใช้' });

    const result = {};
    const workYears = calcWorkYears(user.start_date, new Date());

    for (const [type, info] of Object.entries(LEAVE_TYPES)) {
      if (type === 'annual') {
        const bal = await getAnnualLeaveBalance(userId);
        result[type] = {
          name: info.name,
          quota_hours: bal.quota,
          used_hours: bal.used,
          remaining_hours: bal.remaining,
          quota_days: bal.quota / WORK_HOURS_PER_DAY,
          used_days: bal.used / WORK_HOURS_PER_DAY,
          remaining_days: bal.remaining / WORK_HOURS_PER_DAY,
          work_years: workYears
        };
      } else {
        const quotaHours = info.quota_days * WORK_HOURS_PER_DAY;
        const leaveYear = new Date().getFullYear();
        const q = await pool.query(
          'SELECT * FROM leave_quotas WHERE user_id=$1 AND leave_year=$2 AND leave_type=$3',
          [userId, leaveYear, type]
        );
        let row = q.rows[0];
        if (!row) {
          await pool.query(
            'INSERT INTO leave_quotas (user_id,leave_year,leave_type,quota,used_hours,carried_hours) VALUES ($1,$2,$3,$4,0,0) ON CONFLICT DO NOTHING',
            [userId, leaveYear, type, quotaHours]
          );
          row = { quota: quotaHours, used_hours: 0, carried_hours: 0 };
        }
        const quota   = parseFloat(row.quota);
        const used    = parseFloat(row.used_hours);
        const remaining = quota - used;
        result[type] = {
          name: info.name,
          quota_hours: quota,
          used_hours: used,
          remaining_hours: remaining,
          quota_days: quota / WORK_HOURS_PER_DAY,
          used_days: used / WORK_HOURS_PER_DAY,
          remaining_days: remaining / WORK_HOURS_PER_DAY
        };
      }
    }
    res.json(result);
  } catch(e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// คำนวณชั่วโมงลา (preview ก่อนยื่น)
app.post('/api/leave/calculate', requireLogin, async (req, res) => {
  try {
    const { start_datetime, end_datetime } = req.body;
    if (!start_datetime || !end_datetime)
      return res.status(400).json({ error: 'กรุณาระบุวันเวลาเริ่มต้นและสิ้นสุด' });
    const userR = await pool.query('SELECT work_schedule FROM users WHERE id=$1', [req.session.user.id]);
    const userSch = userR.rows[0]?.work_schedule || 'office';
    const hpd = (SCHEDULES[userSch] || SCHEDULES.office).hpd;
    const hours = calcWorkHours(start_datetime, end_datetime, userSch);
    if (hours < MIN_LEAVE_HOURS)
      return res.status(400).json({ error: `ลาขั้นต่ำ ${MIN_LEAVE_HOURS * 60} นาที` });
    const days = hours / hpd;
    res.json({ hours: Math.round(hours*100)/100, days: Math.round(days*100)/100 });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ยื่นใบลา
app.post('/api/leave', requireLogin, async (req, res) => {
  try {
    const { leave_type, start_datetime, end_datetime, reason } = req.body;
    if (!LEAVE_TYPES[leave_type]) return res.status(400).json({ error: 'ประเภทการลาไม่ถูกต้อง' });

    const userId = req.session.user.id;
    const userSchR = await pool.query('SELECT work_schedule FROM users WHERE id=$1', [userId]);
    const userSch = userSchR.rows[0]?.work_schedule || 'office';
    const hpd = (SCHEDULES[userSch] || SCHEDULES.office).hpd;

    const hours = calcWorkHours(start_datetime, end_datetime, userSch);
    if (hours < MIN_LEAVE_HOURS)
      return res.status(400).json({ error: `ลาขั้นต่ำ ${MIN_LEAVE_HOURS * 60} นาที` });

    const days = hours / hpd;

    // ตรวจ quota (ยกเว้น sick, work_injury, military, unpaid ที่ไม่จำกัดเข้มงวด)
    if (leave_type === 'annual') {
      await grantAnnualLeaveIfDue(userId);
      const bal = await getAnnualLeaveBalance(userId);
      if (bal.remaining < hours)
        return res.status(400).json({ error: `วันพักร้อนไม่เพียงพอ (คงเหลือ ${(bal.remaining/WORK_HOURS_PER_DAY).toFixed(2)} วัน)` });
    }

    const userR   = await pool.query('SELECT * FROM users WHERE id=$1', [userId]);
    const user    = userR.rows[0];
    // สายผู้อนุมัติ: ไล่ manager_id ขึ้นไปจนสุดสาย (พนักงาน -> หัวหน้า -> หัวหน้าของหัวหน้า -> ...)
    const chain = await buildApprovalChain(userId);
    const approverId = chain[0] || null;

    // generateLeaveNo() ใช้ COUNT(*) ซึ่งชนกันได้เมื่อยื่นพร้อมกัน — retry ด้วยเลขใหม่เมื่อชนกัน
    let leaveNo, leaveId;
    for (let attempt = 1; ; attempt++) {
      leaveNo = await generateLeaveNo();
      try {
        const ins = await pool.query(
          `INSERT INTO leave_requests
            (leave_no,user_id,leave_type,start_datetime,end_datetime,hours,days,reason,status,approver_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9) RETURNING id`,
          [leaveNo, userId, leave_type, start_datetime, end_datetime, hours, days, reason||'', approverId]
        );
        leaveId = ins.rows[0].id;
        break;
      } catch (e) {
        if (e.code === '23505' && e.constraint === 'leave_requests_leave_no_key' && attempt < 5) continue;
        throw e;
      }
    }

    for (let i = 0; i < chain.length; i++) {
      await pool.query(
        `INSERT INTO leave_approval_steps (leave_request_id,step_order,approver_id,status) VALUES ($1,$2,$3,'pending')`,
        [leaveId, i + 1, chain[i]]
      );
    }
    await pool.query(
      `INSERT INTO leave_action_log (leave_request_id,actor_id,action) VALUES ($1,$2,'submitted')`,
      [leaveId, userId]
    );

    // Email หัวหน้าขั้นแรก
    if (approverId) {
      const approverR = await pool.query('SELECT * FROM users WHERE id=$1', [approverId]);
      await sendLeaveApprovalEmail(approverR.rows[0], user, { leave_type, start_datetime, end_datetime, hours, days, reason });
    }

    res.json({ ok: true, leave_no: leaveNo, hours, days });
  } catch(e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ดูใบลาของตัวเอง
app.get('/api/leave/my', requireLogin, async (req, res) => {
  const r = await pool.query(
    `SELECT lr.*, u.name as user_name, u.dept, a.name as approver_name,
            (SELECT step_order FROM leave_approval_steps WHERE leave_request_id=lr.id AND status='pending' ORDER BY step_order LIMIT 1) AS current_step,
            (SELECT COUNT(*) FROM leave_approval_steps WHERE leave_request_id=lr.id) AS total_steps,
            (SELECT json_agg(json_build_object('step_order', s.step_order, 'status', s.status, 'approver_name', a2.name) ORDER BY s.step_order)
             FROM leave_approval_steps s LEFT JOIN users a2 ON s.approver_id=a2.id
             WHERE s.leave_request_id=lr.id) AS steps
     FROM leave_requests lr
     LEFT JOIN users u ON lr.user_id=u.id
     LEFT JOIN users a ON lr.approver_id=a.id
     WHERE lr.user_id=$1 ORDER BY lr.created_at DESC`,
    [req.session.user.id]
  );
  res.json(r.rows);
});

// ดูใบลาที่รอฉันอนุมัติ
// เห็นถ้า: เป็น admin (เห็นทุกใบ) หรือถูกกำหนดเป็นผู้อนุมัติขั้นปัจจุบัน (approver_id) หรือเป็นหัวหน้าปัจจุบันของผู้ยื่น (u.manager_id, เฉพาะขั้นแรก)
// เงื่อนไขหลังจำเป็นเพราะ approver_id ของขั้นแรกอิงจาก manager_id ตอนยื่นใบลา ถ้ามีการแก้/ตั้งรหัสหัวหน้าใหม่ทีหลัง ใบลาเก่าจะไม่ตามไปด้วยถ้าไม่เช็ค manager_id ปัจจุบันประกอบ
app.get('/api/leave/pending', requireLogin, async (req, res) => {
  const isAdmin = req.session.user.role === 'admin';
  const r = await pool.query(
    `SELECT lr.*, u.name as user_name, u.dept, u.email as user_email,
            (SELECT step_order FROM leave_approval_steps WHERE leave_request_id=lr.id AND status='pending' ORDER BY step_order LIMIT 1) AS current_step,
            (SELECT COUNT(*) FROM leave_approval_steps WHERE leave_request_id=lr.id) AS total_steps,
            (SELECT json_agg(json_build_object('step_order', s.step_order, 'status', s.status, 'approver_name', a.name) ORDER BY s.step_order)
             FROM leave_approval_steps s LEFT JOIN users a ON s.approver_id=a.id
             WHERE s.leave_request_id=lr.id) AS steps
     FROM leave_requests lr
     LEFT JOIN users u ON lr.user_id=u.id
     WHERE lr.status='pending' AND ($2 OR lr.approver_id=$1 OR u.manager_id=$1)
     ORDER BY lr.created_at DESC`,
    [req.session.user.id, isAdmin]
  );
  res.json(r.rows);
});

// ปฏิทินการลาของลูกทีม (รายเดือน) — หัวหน้าเห็นเฉพาะลูกน้องตรง, admin เห็นทุกคน
app.get('/api/leave/team', requireLogin, async (req, res) => {
  try {
    const me = req.session.user;
    const y = parseInt(req.query.year) || new Date().getFullYear();
    const m = parseInt(req.query.month) || (new Date().getMonth() + 1);
    const startOfMonth = `${y}-${String(m).padStart(2, '0')}-01`;
    const endOfMonth = new Date(y, m, 0).toISOString().split('T')[0];

    const params = [startOfMonth, endOfMonth];
    let userFilter = '';
    if (me.role !== 'admin') {
      userFilter = 'AND u.manager_id = $3';
      params.push(me.id);
    }

    const r = await pool.query(`
      SELECT lr.id, lr.leave_type, lr.start_datetime, lr.end_datetime, lr.days,
             u.id as user_id, u.name as user_name, u.dept
      FROM leave_requests lr
      JOIN users u ON lr.user_id = u.id
      WHERE lr.status = 'approved'
        AND lr.start_datetime::date <= $2::date
        AND lr.end_datetime::date >= $1::date
        ${userFilter}
      ORDER BY lr.start_datetime
    `, params);
    res.json(r.rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ดูใบลาทั้งหมด (Admin)
app.get('/api/leave/all', requireLogin, requireAdmin, async (req, res) => {
  const r = await pool.query(
    `SELECT lr.*, u.name as user_name, u.dept, a.name as approver_name
     FROM leave_requests lr
     LEFT JOIN users u ON lr.user_id=u.id
     LEFT JOIN users a ON lr.approver_id=a.id
     ORDER BY lr.created_at DESC LIMIT 200`
  );
  res.json(r.rows);
});

app.get('/api/leave/report-list', requireLogin, requireLeaveReportAccess, async (req, res) => {
  try {
    const { leave_type, date_from, date_to, status, dept } = req.query;
    const conds = [], params = [];
    if (leave_type) { params.push(leave_type); conds.push(`lr.leave_type=$${params.length}`); }
    if (status)     { params.push(status);     conds.push(`lr.status=$${params.length}`); }
    if (dept)       { params.push(dept);       conds.push(`u.dept=$${params.length}`); }
    if (date_from)  { params.push(date_from);  conds.push(`lr.start_datetime::date >= $${params.length}::date`); }
    if (date_to)    { params.push(date_to);    conds.push(`lr.end_datetime::date <= $${params.length}::date`); }
    const where = conds.length ? 'WHERE ' + conds.join(' AND ') : '';
    const r = await pool.query(
      `SELECT lr.id, lr.leave_no, lr.created_at, lr.leave_type, lr.start_datetime, lr.end_datetime,
              lr.days, lr.hours, lr.status, lr.reject_reason, lr.approved_at,
              u.name as user_name, u.dept, a.name as approver_name,
              (SELECT al.acted_at FROM leave_action_log al WHERE al.leave_request_id=lr.id ORDER BY al.acted_at DESC LIMIT 1) AS last_action_at,
              (SELECT u2.name FROM leave_action_log al2 LEFT JOIN users u2 ON al2.actor_id=u2.id WHERE al2.leave_request_id=lr.id ORDER BY al2.acted_at DESC LIMIT 1) AS last_action_by
       FROM leave_requests lr
       LEFT JOIN users u ON lr.user_id=u.id
       LEFT JOIN users a ON lr.approver_id=a.id
       ${where}
       ORDER BY lr.created_at DESC`, params
    );
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ยกเลิกใบลา (เฉพาะ pending + เจ้าของ)
app.delete('/api/leave/:id', requireLogin, async (req, res) => {
  try {
    const lr = await pool.query('SELECT * FROM leave_requests WHERE id=$1', [req.params.id]);
    const leave = lr.rows[0];
    if (!leave) return res.status(404).json({ error: 'ไม่พบใบลา' });
    if (leave.user_id !== req.session.user.id && req.session.user.role !== 'admin')
      return res.status(403).json({ error: 'ไม่มีสิทธิ์' });
    if (leave.status !== 'pending')
      return res.status(400).json({ error: 'ยกเลิกได้เฉพาะใบลาที่รออนุมัติเท่านั้น' });
    await pool.query(
      `INSERT INTO leave_action_log (leave_request_id,actor_id,action) VALUES ($1,$2,'cancelled')`,
      [req.params.id, req.session.user.id]
    );
    await pool.query('DELETE FROM leave_approval_steps WHERE leave_request_id=$1', [req.params.id]);
    await pool.query('DELETE FROM leave_requests WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// แก้ไขใบลา (เฉพาะ pending + เจ้าของ)
app.put('/api/leave/:id', requireLogin, async (req, res) => {
  try {
    const lr = await pool.query('SELECT * FROM leave_requests WHERE id=$1', [req.params.id]);
    const leave = lr.rows[0];
    if (!leave) return res.status(404).json({ error: 'ไม่พบใบลา' });
    if (leave.user_id !== req.session.user.id && req.session.user.role !== 'admin')
      return res.status(403).json({ error: 'ไม่มีสิทธิ์' });
    if (leave.status !== 'pending')
      return res.status(400).json({ error: 'แก้ไขได้เฉพาะใบลาที่รออนุมัติเท่านั้น' });
    const { leave_type, start_datetime, end_datetime, reason } = req.body;
    const ownerSchR = await pool.query('SELECT work_schedule FROM users WHERE id=$1', [leave.user_id]);
    const ownerSch = ownerSchR.rows[0]?.work_schedule || 'office';
    const ownerHpd = (SCHEDULES[ownerSch] || SCHEDULES.office).hpd;
    const hours = calcWorkHours(start_datetime, end_datetime, ownerSch);
    if (hours < MIN_LEAVE_HOURS)
      return res.status(400).json({ error: `ระยะเวลาลาน้อยเกินไป (ขั้นต่ำ ${MIN_LEAVE_HOURS} ชม.)` });
    const days = hours / ownerHpd;
    await pool.query(
      `UPDATE leave_requests SET leave_type=$1,start_datetime=$2,end_datetime=$3,hours=$4,days=$5,reason=$6 WHERE id=$7`,
      [leave_type, start_datetime, end_datetime,
       Math.round(hours*100)/100, Math.round(days*100)/100, reason||'', req.params.id]
    );
    await pool.query(
      `INSERT INTO leave_action_log (leave_request_id,actor_id,action) VALUES ($1,$2,'edited')`,
      [req.params.id, req.session.user.id]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// อนุมัติ / ไม่อนุมัติ — ไต่ทีละขั้นตามสาย leave_approval_steps จนถึงขั้นสุดท้ายจึงจะถือว่าอนุมัติสมบูรณ์
// ถ้าปฏิเสธที่ขั้นใดขั้นหนึ่ง ใบลาจะจบทันที (ขั้นที่เหลือถูก skip) ไม่ไต่ต่อ
app.put('/api/leave/:id/approve', requireLogin, async (req, res) => {
  try {
    const { status, reject_reason } = req.body;
    const lr    = await pool.query(
      `SELECT lr.*, u.manager_id AS current_manager_id
       FROM leave_requests lr LEFT JOIN users u ON lr.user_id=u.id
       WHERE lr.id=$1`,
      [req.params.id]
    );
    const leave = lr.rows[0];
    if (!leave) return res.status(404).json({ error: 'ไม่พบใบลา' });
    if (leave.status !== 'pending') return res.status(400).json({ error: 'ใบลานี้ถูกพิจารณาไปแล้ว' });

    const stepR = await pool.query(
      `SELECT * FROM leave_approval_steps WHERE leave_request_id=$1 AND status='pending' ORDER BY step_order LIMIT 1`,
      [req.params.id]
    );
    const activeStep = stepR.rows[0];
    if (!activeStep) return res.status(400).json({ error: 'ไม่มีขั้นตอนที่รออนุมัติ' });

    const me = req.session.user;
    const canApprove = me.role === 'admin' || activeStep.approver_id === me.id ||
      (activeStep.step_order === 1 && leave.current_manager_id === me.id);
    if (!canApprove) return res.status(403).json({ error: 'ไม่มีสิทธิ์อนุมัติ' });

    if (status === 'rejected') {
      await pool.query(
        `UPDATE leave_approval_steps SET status='rejected',reject_reason=$1,acted_at=(NOW() AT TIME ZONE 'Asia/Bangkok') WHERE id=$2`,
        [reject_reason||null, activeStep.id]
      );
      await pool.query(
        `UPDATE leave_approval_steps SET status='skipped' WHERE leave_request_id=$1 AND step_order>$2 AND status='pending'`,
        [req.params.id, activeStep.step_order]
      );
      await pool.query(
        `UPDATE leave_requests SET status=$1,reject_reason=$2,approved_at=(NOW() AT TIME ZONE 'Asia/Bangkok') WHERE id=$3`,
        [status, reject_reason||null, req.params.id]
      );
      await pool.query(
        `INSERT INTO leave_action_log (leave_request_id,actor_id,action,step_order) VALUES ($1,$2,'rejected',$3)`,
        [req.params.id, me.id, activeStep.step_order]
      );

      const userR = await pool.query('SELECT * FROM users WHERE id=$1', [leave.user_id]);
      const user  = userR.rows[0];
      if (user && user.email && process.env.SMTP_USER) {
        await transporter.sendMail({
          from: process.env.SMTP_USER,
          to: user.email,
          subject: `[ใบลา ${leave.leave_no}] ไม่อนุมัติ ❌`,
          html: `
            <h3>ผลการพิจารณาใบลา ${leave.leave_no}</h3>
            <p><b>สถานะ:</b> ไม่อนุมัติ ❌</p>
            <p><b>ประเภท:</b> ${LEAVE_TYPES[leave.leave_type]?.name || leave.leave_type}</p>
            <p><b>วันที่:</b> ${new Date(leave.start_datetime).toLocaleString('th-TH')} - ${new Date(leave.end_datetime).toLocaleString('th-TH')}</p>
            <p><b>จำนวน:</b> ${parseFloat(leave.hours).toFixed(2)} ชม. (${parseFloat(leave.days).toFixed(2)} วัน)</p>
            ${reject_reason ? `<p><b>เหตุผลที่ไม่อนุมัติ:</b> ${reject_reason}</p>` : ''}
          `
        }).catch(e => console.log('Email error:', e.message));
      }

      return res.json({ ok: true, fully_approved: false, rejected: true });
    }

    // status === 'approved'
    await pool.query(
      `UPDATE leave_approval_steps SET status='approved',acted_at=(NOW() AT TIME ZONE 'Asia/Bangkok') WHERE id=$1`,
      [activeStep.id]
    );
    await pool.query(
      `INSERT INTO leave_action_log (leave_request_id,actor_id,action,step_order) VALUES ($1,$2,'approved',$3)`,
      [req.params.id, me.id, activeStep.step_order]
    );

    const nextStepR = await pool.query(
      `SELECT * FROM leave_approval_steps WHERE leave_request_id=$1 AND step_order=$2`,
      [req.params.id, activeStep.step_order + 1]
    );
    const nextStep = nextStepR.rows[0];

    if (nextStep) {
      // ยังไม่ครบทุกขั้น — ส่งต่อให้ผู้อนุมัติขั้นถัดไป ใบลายังคง pending และยังไม่หัก quota
      await pool.query('UPDATE leave_requests SET approver_id=$1 WHERE id=$2', [nextStep.approver_id, req.params.id]);
      const userR = await pool.query('SELECT * FROM users WHERE id=$1', [leave.user_id]);
      const nextApproverR = await pool.query('SELECT * FROM users WHERE id=$1', [nextStep.approver_id]);
      await sendLeaveApprovalEmail(nextApproverR.rows[0], userR.rows[0], leave);
      return res.json({ ok: true, fully_approved: false });
    }

    // ขั้นสุดท้าย — อนุมัติสมบูรณ์ ค่อยหัก quota
    await pool.query(
      `UPDATE leave_requests SET status=$1,reject_reason=$2,approved_at=(NOW() AT TIME ZONE 'Asia/Bangkok') WHERE id=$3`,
      ['approved', null, req.params.id]
    );

    const leaveYear = new Date(leave.start_datetime).getFullYear();
    if (leave.leave_type === 'annual') {
      // หักจาก quota ปีเก่าสุดที่ยังเหลือก่อน
      let remaining = parseFloat(leave.hours);
      const quotas = await pool.query(
        'SELECT * FROM leave_quotas WHERE user_id=$1 AND leave_type=$2 AND quota > used_hours ORDER BY leave_year',
        [leave.user_id, 'annual']
      );
      for (const q of quotas.rows) {
        if (remaining <= 0) break;
        const avail = parseFloat(q.quota) - parseFloat(q.used_hours);
        const deduct = Math.min(avail, remaining);
        await pool.query(
          'UPDATE leave_quotas SET used_hours=used_hours+$1 WHERE id=$2',
          [deduct, q.id]
        );
        remaining -= deduct;
      }
    } else {
      await pool.query(
        `INSERT INTO leave_quotas (user_id,leave_year,leave_type,quota,used_hours,carried_hours)
         VALUES ($1,$2,$3,$4,$5,0)
         ON CONFLICT (user_id,leave_year,leave_type)
         DO UPDATE SET used_hours = leave_quotas.used_hours + $5`,
        [leave.user_id, leaveYear, leave.leave_type,
         LEAVE_TYPES[leave.leave_type].quota_days * WORK_HOURS_PER_DAY,
         leave.hours]
      );
    }

    // Email พนักงาน
    const userR = await pool.query('SELECT * FROM users WHERE id=$1', [leave.user_id]);
    const user  = userR.rows[0];
    if (user && user.email && process.env.SMTP_USER) {
      await transporter.sendMail({
        from: process.env.SMTP_USER,
        to: user.email,
        subject: `[ใบลา ${leave.leave_no}] อนุมัติแล้ว ✅`,
        html: `
          <h3>ผลการพิจารณาใบลา ${leave.leave_no}</h3>
          <p><b>สถานะ:</b> อนุมัติแล้ว ✅</p>
          <p><b>ประเภท:</b> ${LEAVE_TYPES[leave.leave_type]?.name || leave.leave_type}</p>
          <p><b>วันที่:</b> ${new Date(leave.start_datetime).toLocaleString('th-TH')} - ${new Date(leave.end_datetime).toLocaleString('th-TH')}</p>
          <p><b>จำนวน:</b> ${parseFloat(leave.hours).toFixed(2)} ชม. (${parseFloat(leave.days).toFixed(2)} วัน)</p>
        `
      }).catch(e => console.log('Email error:', e.message));
    }

    res.json({ ok: true, fully_approved: true });
  } catch(e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ประวัติการทำรายการของใบลา (ยื่น/อนุมัติ/ไม่อนุมัติ/แก้ไข/ยกเลิก) พร้อมวัน/เวลาและชื่อผู้ทำรายการ
app.get('/api/leave/:id/timeline', requireLogin, async (req, res) => {
  try {
    const lr = await pool.query('SELECT * FROM leave_requests WHERE id=$1', [req.params.id]);
    const leave = lr.rows[0];
    if (!leave) return res.status(404).json({ error: 'ไม่พบใบลา' });
    const me = req.session.user;
    let hasReportAccess = me.role === 'admin';
    if (!hasReportAccess) {
      const r = await pool.query('SELECT can_view_leave_report FROM users WHERE id=$1', [me.id]);
      hasReportAccess = !!r.rows[0]?.can_view_leave_report;
    }
    const isApproverInChain = await pool.query(
      'SELECT 1 FROM leave_approval_steps WHERE leave_request_id=$1 AND approver_id=$2 LIMIT 1',
      [req.params.id, me.id]
    );
    if (leave.user_id !== me.id && !hasReportAccess && isApproverInChain.rows.length === 0)
      return res.status(403).json({ error: 'ไม่มีสิทธิ์ดูประวัติใบลานี้' });

    const r = await pool.query(
      `SELECT al.action, al.step_order, al.acted_at, u.name as actor_name
       FROM leave_action_log al LEFT JOIN users u ON al.actor_id=u.id
       WHERE al.leave_request_id=$1 ORDER BY al.acted_at ASC, al.id ASC`,
      [req.params.id]
    );
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// พรีวิวสายอนุมัติของพนักงานคนหนึ่ง (ไล่ manager_id) — ให้ admin ตรวจสอบก่อนใช้งานจริง
app.get('/api/users/:id/approval-chain', requireLogin, requireAdmin, async (req, res) => {
  try {
    const chain = await buildApprovalChain(parseInt(req.params.id));
    if (chain.length === 0) return res.json([]);
    const r = await pool.query(
      `SELECT id, name, dept FROM users WHERE id = ANY($1::int[])`,
      [chain]
    );
    const byId = Object.fromEntries(r.rows.map(u => [u.id, u]));
    res.json(chain.map((id, i) => ({ step_order: i + 1, ...byId[id] })));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// รายงานสรุปการลา (Admin)
app.get('/api/leave/report', requireLogin, requireLeaveReportAccess, async (req, res) => {
  const year = req.query.year || new Date().getFullYear();
  const r = await pool.query(`
    SELECT u.dept,
      COUNT(DISTINCT u.id) as emp_count,
      COUNT(lr.id) as total_requests,
      SUM(CASE WHEN lr.status='approved' THEN lr.hours ELSE 0 END) as total_hours,
      SUM(CASE WHEN lr.status='approved' THEN lr.days  ELSE 0 END) as total_days,
      SUM(CASE WHEN lr.status='approved' THEN 1 ELSE 0 END) as approved,
      SUM(CASE WHEN lr.status='pending'  THEN 1 ELSE 0 END) as pending,
      SUM(CASE WHEN lr.status='rejected' THEN 1 ELSE 0 END) as rejected
    FROM users u
    LEFT JOIN leave_requests lr ON u.id=lr.user_id
      AND EXTRACT(YEAR FROM lr.created_at)=$1
    WHERE u.role != 'admin'
    GROUP BY u.dept ORDER BY u.dept
  `, [year]);
  res.json(r.rows);
});

// ดึงข้อมูลอายุงานและ quota สำหรับแสดง
app.get('/api/leave/annual-log/:userId', requireLogin, async (req, res) => {
  const r = await pool.query(
    'SELECT * FROM annual_leave_log WHERE user_id=$1 ORDER BY work_year',
    [req.params.userId]
  );
  res.json(r.rows);
});

// ============================================================
// วิธีใช้: เพิ่มโค้ดนี้ใน server.js ก่อนบรรทัด const PORT = ...
// แล้วรันคำสั่ง: npm install multer xlsx
// ============================================================

const multer = require('multer');
const XLSX   = require('xlsx');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
  fileFilter: (req, file, cb) => {
    if (file.mimetype.includes('spreadsheet') || file.originalname.endsWith('.xlsx'))
      cb(null, true);
    else
      cb(Object.assign(new Error('รองรับเฉพาะไฟล์ .xlsx เท่านั้น'), { status: 400 }));
  }
});


// ======== GET /api/users/template ========
app.get('/api/users/template', requireLogin, requireAdmin, (req, res) => {
  const XLSX = require('xlsx');
  const wb = XLSX.utils.book_new();

  // Header rows (4 rows)
  const headers = [
    ['แบบฟอร์มนำเข้าพนักงาน - Employee Import Template'],
    ['กรุณากรอกข้อมูลตั้งแต่แถวที่ 5 เป็นต้นไป'],
    ['(*) = จำเป็นต้องกรอก'],
    [
      'รหัสพนักงาน', 'ชื่อ(*)', 'นามสกุล(*)', 'Email (ไม่บังคับ)',
      'แผนก(*)', 'ตำแหน่ง', 'วันเริ่มงาน (YYYY-MM-DD)', 'ประเภทพนักงาน',
      'รหัสหัวหน้า', 'Username(*)', 'Password(*)', 'Role(*) (admin/user)',
      'โควต้าพักร้อน (ชม.)', 'โควต้าลาป่วย (ชม.)', 'โควต้าลากิจ (ชม.)', 'หมายเหตุ',
      'เบอร์โทรภายใน', 'Site (Head Office/Branch/Factory1/Factory2)',
      'ระดับตำแหน่ง 1-8 (1=Sr.Manager 2=Manager 3=Vice Manager 4=Asst.Manager 5=Senior Supervisor 6=Supervisor 7=Chief 8=Staff)',
      'วันเกิด (YYYY-MM-DD)'
    ]
  ];

  // Example row
  const example = [
    ['10001','สมชาย','ใจดี','somchai@earth-th.com',
     'IT','Developer','2023-01-01','full-time',
     '','somchai','Pass1234','user',
     '98','','','',
     '109','Head Office','2','1990-05-20']
  ];

  const ws = XLSX.utils.aoa_to_sheet([...headers, ...example]);
  ws['!cols'] = Array(20).fill({ wch: 18 });
  XLSX.utils.book_append_sheet(wb, ws, 'Employee_Template');

  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  res.setHeader('Content-Disposition', 'attachment; filename="employee_template.xlsx"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(buf);
});

// ======== POST /api/users/bulk-upload ========
app.post('/api/users/bulk-upload', requireLogin, requireAdmin,
  upload.single('file'),
  async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'ไม่พบไฟล์' });

      const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
      const ws = wb.Sheets['Employee_Template'];
      if (!ws)
        return res.status(400).json({ error: 'ไม่พบ sheet "Employee_Template" — กรุณาใช้ template ที่กำหนด' });

      // อ่านตั้งแต่แถว 5 (index 4) เป็นต้นไป, ข้าม header 4 แถวแรก
      const rows = XLSX.utils.sheet_to_json(ws, { range: 4, header: 1, defval: '' });

      const WORK_HOURS = 8 + (10 / 60); // 8.1667 ชม./วัน
      const results = { success: [], errors: [] };
      const supervisorMap = {}; // { empUsername: supervisorEmpId }

      const ORG_SITES = { 'head office': 'head_office', 'branch': 'branch', 'factory1': 'factory1', 'factory 1': 'factory1', 'factory2': 'factory2', 'factory 2': 'factory2' };
      function normalizeOrgSite(raw) {
        const key = String(raw||'').trim().toLowerCase();
        return ORG_SITES[key] || null;
      }

      for (let i = 0; i < rows.length; i++) {
        const row    = rows[i];
        const rowNum = i + 5;

        // ข้ามแถวว่าง
        if (!row[0] && !row[1] && !row[9]) continue;

        const [
          empId, firstName, lastName, email,
          dept, position, startDate, empType,
          supervisorEmpId, _usernameCol, password, role,
          annualHours, sickHours, personalHours, notes,
          telExt, orgSiteRaw, orgLevelRaw, birthRaw
        ] = row;

        // ใช้ รหัสพนักงาน (A) เป็น username เสมอ
        const username = empId;

        // ตรวจ required fields
        const missing = [];
        if (!empId)          missing.push('รหัสพนักงาน (A)');
        if (!firstName)      missing.push('ชื่อ (B)');
        if (!lastName)       missing.push('นามสกุล (C)');
        if (!dept)          missing.push('แผนก (E)');
        if (!password)       missing.push('Password (K)');
        if (!role)           missing.push('Role (L)');

        if (missing.length > 0) {
          results.errors.push({ row: rowNum, error: `ขาดข้อมูล: ${missing.join(', ')}` });
          continue;
        }

        // ตรวจ role ถูกต้อง
        const roleClean = String(role).toLowerCase().trim();
        if (!['admin', 'user'].includes(roleClean)) {
          results.errors.push({ row: rowNum, error: `Role "${role}" ไม่ถูกต้อง (ต้องเป็น admin หรือ user)` });
          continue;
        }

        try {
          const hash = bcrypt.hashSync(String(password), 10);
          const name = `${String(firstName).trim()} ${String(lastName).trim()}`;
          const usernameClean = String(username).trim();

          // แปลงวันที่
          let parsedDate = null;
          if (startDate) {
            if (startDate instanceof Date) {
              parsedDate = startDate.toISOString().split('T')[0];
            } else {
              const d = new Date(startDate);
              if (!isNaN(d)) parsedDate = d.toISOString().split('T')[0];
            }
          }

          // วันเกิด: ไม่บังคับ รับทั้งเซลล์วันที่ของ Excel และข้อความ YYYY-MM-DD (ถ้าปีเกิน 2400 ถือเป็น พ.ศ. แล้วลบ 543)
          let birthDate = null;
          if (birthRaw) {
            let y, mo, d;
            if (birthRaw instanceof Date && !isNaN(birthRaw)) {
              [y, mo, d] = birthRaw.toISOString().split('T')[0].split('-').map(Number);
            } else {
              const bm = String(birthRaw).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
              if (bm) [y, mo, d] = [+bm[1], +bm[2], +bm[3]];
            }
            if (y && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
              if (y > 2400) y -= 543;
              birthDate = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
            }
          }
          const emailClean = email ? String(email).trim() : null;

          // annual_leave_quota เก็บเป็น วัน (ปัดเศษ)
          const annualH = parseFloat(annualHours) || (6 * WORK_HOURS);
          const annualDays = Math.round(annualH / WORK_HOURS);

          // UPSERT: ถ้ามีอยู่แล้วให้ทับข้อมูล
          // ประเภทพนักงาน: พนักงานประจำ+โรงงาน → factory, อื่นๆ → office
          const workSch = String(empType||'').includes('โรงงาน') ? 'factory' : 'office';
          const positionClean = position ? String(position).trim() : null;
          const telExtClean   = telExt ? String(telExt).trim() : null;
          const orgSite       = normalizeOrgSite(orgSiteRaw);
          const orgLevelNum   = parseInt(orgLevelRaw);
          const orgLevel      = (orgLevelNum >= 1 && orgLevelNum <= 8) ? orgLevelNum : null;

          const upsertResult = await pool.query(
            `INSERT INTO users (username,password,name,dept,role,email,start_date,annual_leave_quota,work_schedule,position,tel_ext,org_site,org_level,birth_date)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
             ON CONFLICT (username) DO UPDATE SET
               password = EXCLUDED.password,
               name = EXCLUDED.name,
               dept = EXCLUDED.dept,
               role = EXCLUDED.role,
               email = COALESCE(EXCLUDED.email, users.email),
               birth_date = COALESCE(EXCLUDED.birth_date, users.birth_date),
               start_date = EXCLUDED.start_date,
               annual_leave_quota = EXCLUDED.annual_leave_quota,
               work_schedule = EXCLUDED.work_schedule,
               position = EXCLUDED.position,
               tel_ext = EXCLUDED.tel_ext,
               org_site = EXCLUDED.org_site,
               org_level = EXCLUDED.org_level
             RETURNING id`,
            [usernameClean, hash, name, String(dept).trim(),
             roleClean, emailClean, parsedDate, annualDays, workSch,
             positionClean, telExtClean, orgSite, orgLevel, birthDate]
          );

          const userId    = upsertResult.rows[0].id;
          const leaveYear = new Date().getFullYear();

          // ตั้งค่า leave_quotas (ON CONFLICT DO NOTHING เพื่อไม่ทับข้อมูลการลาที่ใช้ไปแล้ว)
          const leaveSetup = [
            ['annual',   annualH],
            ['sick',     parseFloat(sickHours)     || 40],
            ['personal', parseFloat(personalHours) || 16],
          ];

          for (const [type, hours] of leaveSetup) {
            await pool.query(
              `INSERT INTO leave_quotas (user_id,leave_year,leave_type,quota,used_hours,carried_hours)
               VALUES ($1,$2,$3,$4,0,0) ON CONFLICT DO NOTHING`,
              [userId, leaveYear, type, hours]
            );
          }

          // เก็บ supervisorEmpId ไว้ทำ pass 2
          if (supervisorEmpId && String(supervisorEmpId).trim()) {
            supervisorMap[usernameClean] = String(supervisorEmpId).trim();
          }

          results.success.push({ row: rowNum, username: usernameClean, name });
        } catch (e) {
          results.errors.push({ row: rowNum, error: e.message });
        }
      }

      // ===== Pass 2: อัปเดต manager_id =====
      for (const [empUsername, supEmpId] of Object.entries(supervisorMap)) {
        try {
          const supRow = await pool.query('SELECT id FROM users WHERE username=$1', [supEmpId]);
          if (supRow.rows.length > 0) {
            await pool.query('UPDATE users SET manager_id=$1 WHERE username=$2', [supRow.rows[0].id, empUsername]);
          } else {
            results.errors.push({ row: '-', error: `ไม่พบหัวหน้า "${supEmpId}" สำหรับพนักงาน "${empUsername}"` });
          }
        } catch(e) {
          results.errors.push({ row: '-', error: `update manager_id: ${e.message}` });
        }
      }

      res.json({
        ok: true,
        total:         results.success.length + results.errors.length,
        success_count: results.success.length,
        error_count:   results.errors.length,
        success:       results.success,
        errors:        results.errors
      });

    } catch (e) {
      console.error('Bulk upload error:', e);
      res.status(500).json({ error: e.message });
    }
  }
);

// ======== API DOCUMENTS ========
const docUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }, // 20MB
});

async function isManagerOrAdmin(userId) {
  const user = await pool.query('SELECT role FROM users WHERE id=$1', [userId]);
  if (!user.rows.length) return false;
  if (user.rows[0].role === 'admin') return true;
  const managed = await pool.query('SELECT COUNT(*) FROM users WHERE manager_id=$1', [userId]);
  return parseInt(managed.rows[0].count) > 0;
}

// GET /api/documents/can-manage
app.get('/api/documents/can-manage', requireLogin, async (req, res) => {
  const ok = await isManagerOrAdmin(req.session.user.id);
  res.json({ canManage: ok });
});

// GET /api/documents - list (no file_data)
app.get('/api/documents', requireLogin, async (req, res) => {
  const { dept } = req.query;
  let q = 'SELECT d.id, d.title, d.original_name, d.dept, d.file_size, d.mime_type, d.created_at, u.name AS uploader_name FROM documents d LEFT JOIN users u ON u.id=d.uploaded_by';
  const params = [];
  if (dept) { q += ' WHERE d.dept=$1'; params.push(dept); }
  q += ' ORDER BY d.dept, d.created_at DESC';
  const r = await pool.query(q, params);
  res.json(r.rows);
});

// POST /api/documents - upload
app.post('/api/documents', requireLogin, docUpload.single('file'), async (req, res) => {
  try {
    const canUpload = await isManagerOrAdmin(req.session.user.id);
    if (!canUpload) return res.status(403).json({ error: 'สิทธิ์ไม่เพียงพอ (admin หรือหัวหน้าแผนกเท่านั้น)' });
    if (!req.file) return res.status(400).json({ error: 'ไม่พบไฟล์' });
    const { dept, title } = req.body;
    if (!dept) return res.status(400).json({ error: 'กรุณาระบุแผนก' });
    // multer/busboy decode multipart filenames as latin1 by default — re-decode as utf8
    // so non-ASCII (Thai) filenames don't come out garbled
    const originalName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    await pool.query(
      'INSERT INTO documents (title, original_name, dept, file_data, file_size, mime_type, uploaded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [title || null, originalName, dept, req.file.buffer, req.file.size, req.file.mimetype, req.session.user.id]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// GET /api/documents/:id/download
app.get('/api/documents/:id/download', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT original_name, file_data, mime_type FROM documents WHERE id=$1', [req.params.id]);
  if (!r.rows.length) return res.status(404).json({ error: 'ไม่พบเอกสาร' });
  const doc = r.rows[0];
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(doc.original_name)}`);
  res.setHeader('Content-Type', doc.mime_type || 'application/octet-stream');
  res.send(doc.file_data);
});

// DELETE /api/documents/:id
app.delete('/api/documents/:id', requireLogin, async (req, res) => {
  try {
    const canDelete = await isManagerOrAdmin(req.session.user.id);
    if (!canDelete) return res.status(403).json({ error: 'สิทธิ์ไม่เพียงพอ' });
    await pool.query('DELETE FROM documents WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ======== API WEBBOARD ========
async function initWebboard() {
  await pool.query(`CREATE TABLE IF NOT EXISTS webboard_posts (
    id SERIAL PRIMARY KEY, title TEXT NOT NULL, body TEXT,
    category TEXT DEFAULT 'general', user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS webboard_replies (
    id SERIAL PRIMARY KEY, post_id INTEGER REFERENCES webboard_posts(id) ON DELETE CASCADE,
    body TEXT NOT NULL, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
}
dbReady.then(() => initWebboard()).catch(console.error);

app.get('/api/webboard', requireLogin, async (req, res) => {
  const r = await pool.query(
    `SELECT p.*, u.name as author_name,
     (SELECT COUNT(*) FROM webboard_replies r WHERE r.post_id=p.id) as reply_count
     FROM webboard_posts p LEFT JOIN users u ON u.id=p.user_id
     ORDER BY p.created_at DESC LIMIT 100`
  );
  res.json(r.rows);
});
app.get('/api/webboard/:id', requireLogin, async (req, res) => {
  const post = await pool.query(
    `SELECT p.*,u.name as author_name FROM webboard_posts p LEFT JOIN users u ON u.id=p.user_id WHERE p.id=$1`, [req.params.id]
  );
  if (!post.rows.length) return res.status(404).json({ error: 'ไม่พบกระทู้' });
  const replies = await pool.query(
    `SELECT r.*,u.name as author_name FROM webboard_replies r LEFT JOIN users u ON u.id=r.user_id WHERE r.post_id=$1 ORDER BY r.created_at`, [req.params.id]
  );
  res.json({ post: post.rows[0], replies: replies.rows });
});
app.post('/api/webboard', requireLogin, async (req, res) => {
  const { title, body, category } = req.body;
  if (!title) return res.status(400).json({ error: 'กรุณากรอกหัวข้อ' });
  await pool.query(
    'INSERT INTO webboard_posts (title,body,category,user_id) VALUES ($1,$2,$3,$4)',
    [title, body||'', category||'general', req.session.user.id]
  );
  res.json({ ok: true });
});
app.post('/api/webboard/:id/reply', requireLogin, async (req, res) => {
  const { body } = req.body;
  if (!body) return res.status(400).json({ error: 'กรุณากรอกข้อความ' });
  await pool.query(
    'INSERT INTO webboard_replies (post_id,body,user_id) VALUES ($1,$2,$3)',
    [req.params.id, body, req.session.user.id]
  );
  res.json({ ok: true });
});

// ======== CALENDAR (holiday / meeting / training) ========
async function initCalendar() {
  await pool.query(`CREATE TABLE IF NOT EXISTS calendar_events (
    id SERIAL PRIMARY KEY,
    category TEXT NOT NULL CHECK (category IN ('holiday','meeting','training')),
    title TEXT NOT NULL,
    description TEXT,
    event_date DATE NOT NULL,
    time_start TEXT,
    time_end TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
}
dbReady.then(() => initCalendar()).catch(console.error);

app.get('/api/calendar-events', requireLogin, async (req, res) => {
  const { month } = req.query; // 'YYYY-MM'
  let q = 'SELECT * FROM calendar_events';
  const params = [];
  if (month) { q += ` WHERE to_char(event_date,'YYYY-MM')=$1`; params.push(month); }
  q += ' ORDER BY event_date, time_start';
  const r = await pool.query(q, params);
  res.json(r.rows);
});
app.post('/api/calendar-events', requireLogin, requireAdmin, async (req, res) => {
  const { category, title, description, event_date, time_start, time_end } = req.body;
  if (!category || !title || !event_date) return res.status(400).json({ error: 'กรุณากรอกข้อมูลให้ครบ' });
  await pool.query(
    'INSERT INTO calendar_events (category,title,description,event_date,time_start,time_end,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [category, title, description || null, event_date, time_start || null, time_end || null, req.session.user.id]
  );
  res.json({ ok: true });
});
app.delete('/api/calendar-events/:id', requireLogin, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM calendar_events WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ======== KNOWLEDGE BASE ========
async function initKB() {
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_categories (
    id SERIAL PRIMARY KEY, name TEXT NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS kb_articles (
    id SERIAL PRIMARY KEY,
    category_id INTEGER REFERENCES kb_categories(id) ON DELETE CASCADE,
    title TEXT NOT NULL, body TEXT,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
}
dbReady.then(() => initKB()).catch(console.error);

app.get('/api/kb/categories', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT * FROM kb_categories ORDER BY name');
  res.json(r.rows);
});
app.post('/api/kb/categories', requireLogin, requireAdmin, async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: 'กรุณากรอกชื่อหัวข้อ' });
  const r = await pool.query('INSERT INTO kb_categories (name,created_by) VALUES ($1,$2) RETURNING *', [name, req.session.user.id]);
  res.json(r.rows[0]);
});
app.delete('/api/kb/categories/:id', requireLogin, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM kb_categories WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});
app.get('/api/kb/articles', requireLogin, async (req, res) => {
  const { category_id } = req.query;
  let q = 'SELECT * FROM kb_articles';
  const params = [];
  if (category_id) { q += ' WHERE category_id=$1'; params.push(category_id); }
  q += ' ORDER BY created_at DESC';
  const r = await pool.query(q, params);
  res.json(r.rows);
});
app.post('/api/kb/articles', requireLogin, requireAdmin, async (req, res) => {
  const { category_id, title, body } = req.body;
  if (!category_id || !title) return res.status(400).json({ error: 'กรุณากรอกข้อมูลให้ครบ' });
  const r = await pool.query(
    'INSERT INTO kb_articles (category_id,title,body,created_by) VALUES ($1,$2,$3,$4) RETURNING *',
    [category_id, title, body || '', req.session.user.id]
  );
  res.json(r.rows[0]);
});
app.put('/api/kb/articles/:id', requireLogin, requireAdmin, async (req, res) => {
  const { title, body } = req.body;
  await pool.query('UPDATE kb_articles SET title=$1, body=$2 WHERE id=$3', [title, body || '', req.params.id]);
  res.json({ ok: true });
});
app.delete('/api/kb/articles/:id', requireLogin, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM kb_articles WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ======== CSR ========
async function initCSR() {
  await pool.query(`CREATE TABLE IF NOT EXISTS csr_activities (
    id SERIAL PRIMARY KEY, title TEXT NOT NULL, description TEXT, activity_date DATE,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS csr_photos (
    id SERIAL PRIMARY KEY,
    activity_id INTEGER REFERENCES csr_activities(id) ON DELETE CASCADE,
    photo_data BYTEA NOT NULL, mime_type TEXT,
    created_at TIMESTAMP DEFAULT NOW()
  )`);
}
dbReady.then(() => initCSR()).catch(console.error);

app.get('/api/csr/activities', requireLogin, async (req, res) => {
  const r = await pool.query(`
    SELECT a.*, COALESCE(json_agg(p.id) FILTER (WHERE p.id IS NOT NULL), '[]') AS photo_ids
    FROM csr_activities a LEFT JOIN csr_photos p ON p.activity_id=a.id
    GROUP BY a.id ORDER BY a.activity_date DESC NULLS LAST, a.created_at DESC
  `);
  res.json(r.rows);
});
app.post('/api/csr/activities', requireLogin, requireAdmin, docUpload.array('photos', 10), async (req, res) => {
  try {
    const { title, description, activity_date } = req.body;
    if (!title) return res.status(400).json({ error: 'กรุณากรอกชื่อกิจกรรม' });
    const r = await pool.query(
      'INSERT INTO csr_activities (title,description,activity_date,created_by) VALUES ($1,$2,$3,$4) RETURNING id',
      [title, description || null, activity_date || null, req.session.user.id]
    );
    const activityId = r.rows[0].id;
    for (const f of (req.files || [])) {
      await pool.query('INSERT INTO csr_photos (activity_id,photo_data,mime_type) VALUES ($1,$2,$3)', [activityId, f.buffer, f.mimetype]);
    }
    res.json({ ok: true, id: activityId });
  } catch(e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/csr/activities/:id', requireLogin, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM csr_activities WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});
app.get('/api/csr/photos/:id', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT photo_data, mime_type FROM csr_photos WHERE id=$1', [req.params.id]);
  if (!r.rows.length) return res.status(404).end();
  res.setHeader('Content-Type', r.rows[0].mime_type || 'image/jpeg');
  res.send(r.rows[0].photo_data);
});
app.delete('/api/csr/photos/:id', requireLogin, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM csr_photos WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ======== SEARCH ========
app.get('/api/search', requireLogin, async (req, res) => {
  const q = (req.query.q || '').trim();
  if (!q) return res.json([]);
  const like = `%${q}%`;
  const results = [];
  try {
    const posts = await pool.query('SELECT id, title, body FROM posts WHERE title ILIKE $1 OR body ILIKE $1 LIMIT 5', [like]);
    posts.rows.forEach(p => results.push({ type: 'ประกาศ', id: p.id, title: p.title, snippet: (p.body||'').slice(0,120), url: '/index.html' }));

    const docs = await pool.query('SELECT id, title, original_name, dept FROM documents WHERE title ILIKE $1 OR original_name ILIKE $1 LIMIT 5', [like]);
    docs.rows.forEach(d => results.push({ type: 'เอกสาร', id: d.id, title: d.title || d.original_name, snippet: d.dept, url: '/documents.html' }));

    const wb = await pool.query('SELECT id, title, body FROM webboard_posts WHERE title ILIKE $1 OR body ILIKE $1 LIMIT 5', [like]);
    wb.rows.forEach(w => results.push({ type: 'เว็บบอร์ด', id: w.id, title: w.title, snippet: (w.body||'').slice(0,120), url: `/webboard.html?id=${w.id}` }));

    const kb = await pool.query('SELECT id, title, body FROM kb_articles WHERE title ILIKE $1 OR body ILIKE $1 LIMIT 5', [like]);
    kb.rows.forEach(k => results.push({ type: 'Knowledge Base', id: k.id, title: k.title, snippet: (k.body||'').slice(0,120), url: '/knowledge-base.html' }));

    const csr = await pool.query('SELECT id, title, description FROM csr_activities WHERE title ILIKE $1 OR description ILIKE $1 LIMIT 5', [like]);
    csr.rows.forEach(c => results.push({ type: 'MK Activity', id: c.id, title: c.title, snippet: (c.description||'').slice(0,120), url: '/csr.html' }));

    res.json(results);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ======== ISMS NEWS FEED ========
const https = require('https');
const http  = require('http');

let ismsCache = { data: [], fetchedAt: 0 };

function fetchUrl(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    mod.get(url, { headers: { 'User-Agent': 'Mozilla/5.0 IntranetBot/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return fetchUrl(res.headers.location).then(resolve).catch(reject);
      }
      let raw = '';
      res.on('data', d => raw += d);
      res.on('end', () => resolve(raw));
    }).on('error', reject);
  });
}

function parseRSS(xml, source) {
  const items = [];
  const itemRx = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRx.exec(xml)) !== null) {
    const block = m[1];
    const title   = (block.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/)   || [])[1] || '';
    const link    = (block.match(/<link>([\s\S]*?)<\/link>/)                                 || [])[1] || '';
    const pubDate = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/)                           || [])[1] || '';
    const desc    = (block.match(/<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/) || [])[1] || '';
    const cleanDesc = desc.replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, ' ').trim().slice(0, 160);
    if (title && link) items.push({
      title: title.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&#\d+;/g,'').trim(),
      link: link.trim(),
      pubDate: pubDate.trim(),
      desc: cleanDesc,
      source
    });
  }
  return items;
}

async function refreshIsmsNews() {
  const feeds = [
    { url: 'https://feeds.feedburner.com/TheHackersNews', source: 'The Hacker News' },
    { url: 'https://krebsonsecurity.com/feed/', source: 'Krebs on Security' },
    { url: 'https://www.blognone.com/feed', source: 'Blognone' },
  ];
  const ismsKeywords = ['isms','iso 27001','information security','cybersecurity','data breach','ransomware','phishing','vulnerability','pdpa','ความปลอดภัย','ไซเบอร์','cyber','compliance','ข้อมูลส่วนบุคคล','malware','hacker','exploit','security','encryption','ซีเคียวริตี้'];
  let all = [];
  for (const feed of feeds) {
    try {
      const xml = await fetchUrl(feed.url);
      const items = parseRSS(xml, feed.source);
      all = all.concat(items);
    } catch(e) { console.error('RSS fetch error:', feed.source, e.message); }
  }
  // Filter by ISMS keywords
  const filtered = all.filter(item => {
    const txt = (item.title + ' ' + item.desc).toLowerCase();
    return ismsKeywords.some(k => txt.includes(k));
  });
  // Sort by date desc, take top 8
  const sorted = filtered
    .sort((a,b) => new Date(b.pubDate) - new Date(a.pubDate))
    .slice(0, 8);
  ismsCache = { data: sorted.length ? sorted : all.slice(0,8), fetchedAt: Date.now() };
  console.log('ISMS news refreshed:', ismsCache.data.length, 'articles');
}

// Refresh on startup + every 2 hours
refreshIsmsNews().catch(console.error);
setInterval(() => refreshIsmsNews().catch(console.error), 2 * 60 * 60 * 1000);

app.get('/api/isms-news', requireLogin, (req, res) => {
  res.json({ items: ismsCache.data, fetchedAt: ismsCache.fetchedAt });
});


// ======== THAI ECONOMY NEWS ========
let thaiEconCache = { data: [], fetchedAt: 0 };
async function refreshThaiEconNews() {
  const feeds = [
    { url: 'https://feeds.bbci.co.uk/thai/rss.xml', source: 'BBC ไทย' },
    { url: 'https://www.rfa.org/thai/economy/rss2.0', source: 'RFA ไทย' },
    { url: 'https://thestandard.co/feed/', source: 'The Standard' },
  ];
  const econKeywords = ['เศรษฐกิจ','ธุรกิจ','การเงิน','ตลาด','หุ้น','ลงทุน','gdp','inflation','บาท','เงินเฟ้อ','ธนาคาร','economy','finance','trade','export','import','ส่งออก','นำเข้า','งบประมาณ','รายได้','ภาษี'];
  let all = [];
  for (const feed of feeds) {
    try { const xml = await fetchUrl(feed.url); all = all.concat(parseRSS(xml, feed.source)); }
    catch(e) { console.error('Thai econ fetch error:', feed.source, e.message); }
  }
  const filtered = all.filter(item => {
    const txt = (item.title + ' ' + item.desc).toLowerCase();
    return econKeywords.some(k => txt.includes(k));
  });
  const pool2 = (filtered.length >= 3 ? filtered : all).sort((a,b)=>new Date(b.pubDate)-new Date(a.pubDate));
  thaiEconCache = { data: pool2.slice(0, 8), fetchedAt: Date.now() };
  console.log('Thai economy news refreshed:', thaiEconCache.data.length);
}
refreshThaiEconNews().catch(console.error);
setInterval(() => refreshThaiEconNews().catch(console.error), 2 * 60 * 60 * 1000);

app.get('/api/thai-econ-news', requireLogin, (req, res) => {
  res.json({ items: thaiEconCache.data, fetchedAt: thaiEconCache.fetchedAt });
});

// ======== THAI INDUSTRIAL NEWS ========
let thaiIndustrialCache = { data: [], fetchedAt: 0 };
async function refreshThaiIndustrialNews() {
  const feeds = [
    { url: 'https://feeds.bbci.co.uk/thai/rss.xml', source: 'BBC ไทย' },
    { url: 'https://www.rfa.org/thai/rss2.0', source: 'RFA ไทย' },
    { url: 'https://thestandard.co/feed/', source: 'The Standard' },
  ];
  const keywords = ['อุตสาหกรรม','โรงงาน','boi','การผลิต','ยานยนต์','เหล็ก','เคมี','อิเล็กทรอนิกส์','fdi','สินค้า','manufacturing','industrial','factory','automobile','ชิ้นส่วน','พลังงาน','นิคม','ลงทุน','ผลิต'];
  let all = [];
  for (const feed of feeds) {
    try { const xml = await fetchUrl(feed.url); all = all.concat(parseRSS(xml, feed.source)); }
    catch(e) { console.error('Thai industrial fetch error:', feed.source, e.message); }
  }
  const filtered = all.filter(item => {
    const txt = (item.title + ' ' + item.desc).toLowerCase();
    return keywords.some(k => txt.includes(k));
  });
  const pool2 = (filtered.length >= 2 ? filtered : all).sort((a,b)=>new Date(b.pubDate)-new Date(a.pubDate));
  thaiIndustrialCache = { data: pool2.slice(0, 8), fetchedAt: Date.now() };
  console.log('Thai industrial news refreshed:', thaiIndustrialCache.data.length);
}
refreshThaiIndustrialNews().catch(console.error);
setInterval(() => refreshThaiIndustrialNews().catch(console.error), 2 * 60 * 60 * 1000);

app.get('/api/thai-industrial-news', requireLogin, (req, res) => {
  res.json({ items: thaiIndustrialCache.data, fetchedAt: thaiIndustrialCache.fetchedAt });
});

// ======== TECHNOLOGY NEWS ========
let techNewsCache = { data: [], fetchedAt: 0 };
async function refreshTechNews() {
  const feeds = [
    { url: 'https://www.blognone.com/rss.xml', source: 'Blognone' },
    { url: 'https://feeds.bbci.co.uk/thai/rss.xml', source: 'BBC ไทย' },
    { url: 'https://thestandard.co/feed/', source: 'The Standard' },
  ];
  const keywords = ['เทคโนโลยี','ai','ปัญญาประดิษฐ์','แอป','สมาร์ทโฟน','คอมพิวเตอร์','ซอฟต์แวร์','อินเทอร์เน็ต','ไซเบอร์','startup','สตาร์ทอัพ','นวัตกรรม','เทค','tech','digital','ดิจิทัล','chatgpt','gadget','app','โปรแกรม'];
  let all = [];
  for (const feed of feeds) {
    try { const xml = await fetchUrl(feed.url); all = all.concat(parseRSS(xml, feed.source)); }
    catch(e) { console.error('Tech news fetch error:', feed.source, e.message); }
  }
  const filtered = all.filter(item => {
    const txt = (item.title + ' ' + item.desc).toLowerCase();
    return keywords.some(k => txt.includes(k));
  });
  const pool2 = (filtered.length >= 3 ? filtered : all).sort((a,b)=>new Date(b.pubDate)-new Date(a.pubDate));
  techNewsCache = { data: pool2.slice(0, 8), fetchedAt: Date.now() };
  console.log('Tech news refreshed:', techNewsCache.data.length);
}
refreshTechNews().catch(console.error);
setInterval(() => refreshTechNews().catch(console.error), 2 * 60 * 60 * 1000);

app.get('/api/tech-news', requireLogin, (req, res) => {
  res.json({ items: techNewsCache.data, fetchedAt: techNewsCache.fetchedAt });
});



// ======== TEMP: SEED LEAVE TEST DATA ========
app.post('/api/admin/seed-leave-test', requireLogin, requireAdmin, async (req, res) => {
  try {
    // ดึงรายชื่อ user ทั้งหมด
    const usersR = await pool.query('SELECT id, name, dept, manager_id FROM users ORDER BY id');
    const users  = usersR.rows;

    const today = new Date();
    const y = today.getFullYear();
    const results = [];
    let seqNo = Date.now();

    // helper: หาวันทำงาน offset จากวันนี้ (ข้ามเสาร์-อาทิตย์)
    function workday(offsetDays, h, min) {
      const d = new Date(today);
      let step = offsetDays < 0 ? -1 : 1;
      let remaining = Math.abs(offsetDays);
      while (remaining > 0) {
        d.setDate(d.getDate() + step);
        if (d.getDay() !== 0 && d.getDay() !== 6) remaining--;
      }
      d.setHours(h, min, 0, 0);
      return d.toISOString();
    }

    // กรณีทดสอบต่างๆ (แต่ละ user จะได้คนละวัน ไม่ซ้ำกัน)
    const caseTemplates = [
      { label:'ลาป่วย ครึ่งเช้า',        type:'sick',     sh:8,  sm:30, eh:12, em:0,  offsetS:-14, reason:'ไม่สบาย ครึ่งวันเช้า' },
      { label:'ลาป่วย ครึ่งบ่าย',        type:'sick',     sh:13, sm:0,  eh:17, em:40, offsetS:-13, reason:'หมอนัด บ่าย' },
      { label:'ลาป่วย 1 วันเต็ม',        type:'sick',     sh:8,  sm:30, eh:17, em:40, offsetS:-12, reason:'ไข้หวัด' },
      { label:'ลากิจ 30 นาที (ขั้นต่ำ)', type:'personal', sh:8,  sm:30, eh:9,  em:0,  offsetS:-11, reason:'ติดธุระเช้า' },
      { label:'ลากิจ 2 ชม. (10-12น.)',   type:'personal', sh:10, sm:0,  eh:12, em:0,  offsetS:-10, reason:'ธุระส่วนตัว' },
      { label:'ลากิจ ข้ามพักเที่ยง',     type:'personal', sh:11, sm:0,  eh:14, em:0,  offsetS:-9,  reason:'นัดหมอ (ข้ามพักเที่ยง)' },
      { label:'ลาพักร้อน 1 วัน',         type:'annual',   sh:8,  sm:30, eh:17, em:40, offsetS:-8,  reason:'พักผ่อน' },
      { label:'ลาพักร้อน 2 วัน',         type:'annual',   sh:8,  sm:30, eh:17, em:40, offsetS:-20, offsetE:-19, reason:'ท่องเที่ยว' },
      { label:'ลาสมรส 1 วัน',            type:'marriage', sh:8,  sm:30, eh:17, em:40, offsetS:-7,  reason:'แต่งงาน' },
      { label:'ลาตัดเงิน 1 วัน',         type:'unpaid',   sh:8,  sm:30, eh:17, em:40, offsetS:-6,  reason:'กิจส่วนตัว' },
    ];

    for (const user of users) {
      const userResults = [];

      for (let i = 0; i < caseTemplates.length; i++) {
        const c = caseTemplates[i];
        // offset ต่างกันทีละ 1 วัน ไม่ให้ซ้ำกันในคนเดียวกัน (ไม่ใช่แค่ offset แต่ใช้ workday)
        const startDT = workday(c.offsetS, c.sh, c.sm);
        const endDT   = c.offsetE !== undefined
          ? workday(c.offsetE, c.eh, c.em)
          : workday(c.offsetS, c.eh, c.em);

        const seedSch = user.work_schedule || 'office';
        const hours = calcWorkHours(startDT, endDT, seedSch);
        const days  = hours / (SCHEDULES[seedSch]||SCHEDULES.office).hpd;
        const leaveNo = 'TST' + (seqNo++);

        try {
          await pool.query(
            `INSERT INTO leave_requests
              (leave_no,user_id,leave_type,start_datetime,end_datetime,hours,days,reason,status,approver_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)`,
            [leaveNo, user.id, c.type, startDT, endDT,
             Math.round(hours*100)/100, Math.round(days*100)/100, c.reason,
             user.manager_id || null]
          );
          userResults.push({
            กรณี: c.label, ประเภท: c.type,
            ชั่วโมง: Math.round(hours*100)/100,
            วัน: Math.round(days*100)/100,
          });
        } catch(e) {
          userResults.push({ กรณี: c.label, error: e.message });
        }
      }

      results.push({ user: user.name, dept: user.dept, ใบลา: userResults });
    }

    res.json({
      ok: true,
      users: users.length,
      ใบลาต่อคน: caseTemplates.length,
      รวม: users.length * caseTemplates.length,
      ผลลัพธ์: results,
      การคำนวณ: {
        เวลาทำงาน: '08:30-17:40',
        พักเที่ยง: '12:00-13:00',
        ชม_ต่อวัน: Math.round(WORK_HOURS_PER_DAY*100)/100,
        ลาขั้นต่ำ: MIN_LEAVE_HOURS + ' ชม.'
      }
    });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});




// ======== GET /api/admin/leave-list-excel ========
app.get('/api/admin/leave-list-excel', requireLogin, requireLeaveReportAccess, async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const { type, dept, status, from, to } = req.query;
    const LEAVE_LABEL = {
      annual:'ลาพักร้อน', sick:'ลาป่วย', personal:'ลากิจจำเป็น',
      personal_special:'ลากิจพิเศษ', maternity:'ลาคลอด', ordain:'ลาบวช',
      military:'ลาราชการทหาร', marriage:'ลาสมรส',
      work_injury:'ลาป่วยเนื่องจากงาน', unpaid:'ลาตัดเงิน'
    };
    const STATUS_LABEL = { pending:'รออนุมัติ', approved:'อนุมัติ', rejected:'ปฏิเสธ' };

    let sql = `SELECT lr.*, u.name as uname, u.dept, u.username,
                      a.name as approver_name,
                      (SELECT al.acted_at FROM leave_action_log al WHERE al.leave_request_id=lr.id ORDER BY al.acted_at DESC LIMIT 1) AS last_action_at,
                      (SELECT u2.name FROM leave_action_log al2 LEFT JOIN users u2 ON al2.actor_id=u2.id WHERE al2.leave_request_id=lr.id ORDER BY al2.acted_at DESC LIMIT 1) AS last_action_by
               FROM leave_requests lr
               JOIN users u ON lr.user_id = u.id
               LEFT JOIN users a ON lr.approver_id = a.id
               WHERE 1=1`;
    const params = [];
    if (type)   { params.push(type);   sql += ` AND lr.leave_type=$${params.length}`; }
    if (dept)   { params.push(dept);   sql += ` AND u.dept=$${params.length}`; }
    if (status) { params.push(status); sql += ` AND lr.status=$${params.length}`; }
    if (from)   { params.push(from);   sql += ` AND lr.start_datetime>=$${params.length}`; }
    if (to)     { params.push(to);     sql += ` AND lr.end_datetime<=$${params.length}`; }
    sql += ' ORDER BY u.dept, u.name, lr.start_datetime';

    const r = await pool.query(sql, params);
    const rows = r.rows;
    const today = new Date().toLocaleDateString('th-TH',{year:'numeric',month:'long',day:'numeric'});

    const aoa = [];
    aoa.push([`รายการใบลา — ออกรายงาน ณ ${today}`]);
    const filters = [type&&`ประเภท: ${LEAVE_LABEL[type]||type}`, dept&&`แผนก: ${dept}`,
                     status&&`สถานะ: ${STATUS_LABEL[status]||status}`,
                     from&&`ตั้งแต่: ${from}`, to&&`ถึง: ${to}`].filter(Boolean);
    if (filters.length) aoa.push(['ตัวกรอง: ' + filters.join(', ')]);
    aoa.push([]);
    aoa.push(['ลำดับ','เลขใบลา','วันที่/เวลาที่ยื่นใบลา','รหัส','ชื่อ-นามสกุล','แผนก','ประเภทการลา','สถานะ',
              'วันเริ่มลา','เวลาเริ่ม','วันสิ้นสุด','เวลาสิ้นสุด','จำนวน (ชม.)','จำนวน (วัน)','เหตุผล','ผู้อนุมัติ',
              'ทำรายการล่าสุดโดย','วันที่/เวลาที่ทำรายการล่าสุด']);

    rows.forEach((l, i) => {
      const s = fmtThaiDateTime(l.start_datetime);
      const e = fmtThaiDateTime(l.end_datetime);
      const created = fmtThaiDateTime(l.created_at);
      const lastAction = fmtThaiDateTime(l.last_action_at);
      aoa.push([
        i+1, l.leave_no,
        l.created_at ? `${created.date} ${created.time}` : '-',
        l.username, l.uname, l.dept,
        LEAVE_LABEL[l.leave_type]||l.leave_type,
        STATUS_LABEL[l.status]||l.status,
        s.date, s.time, e.date, e.time,
        Math.round(parseFloat(l.hours||0)*100)/100,
        Math.round(parseFloat(l.days||0)*100)/100,
        l.reason||'', l.approver_name||'-',
        l.last_action_by||'-',
        l.last_action_at ? `${lastAction.date} ${lastAction.time}` : '-'
      ]);
    });
    aoa.push([]);
    aoa.push([`รวมทั้งหมด ${rows.length} รายการ`]);

    const ws = XLSX.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [5,14,20,9,20,12,18,10,12,8,12,8,10,8,28,16,16,20].map(w=>({wch:w}));
    ws['!merges'] = [{s:{r:0,c:0},e:{r:0,c:17}}];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'รายการใบลา');

    const buf = XLSX.write(wb, {type:'buffer', bookType:'xlsx'});
    const fname = `leave_list_${new Date().toISOString().split('T')[0]}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    res.setHeader('Content-Type','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch(e) { res.status(500).json({error:e.message}); }
});

// ======== GET /api/admin/leave-balance-excel ========
app.get('/api/admin/leave-balance-excel', requireLogin, requireAdmin, async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const WH = WORK_HOURS_PER_DAY;
    const LEAVE_LABEL = {
      annual:'ลาพักร้อน', sick:'ลาป่วย', personal:'ลากิจจำเป็น',
      personal_special:'ลากิจพิเศษ', maternity:'ลาคลอด', ordain:'ลาบวช',
      military:'ลาราชการทหาร', marriage:'ลาสมรส',
      work_injury:'ลาป่วยเนื่องจากงาน', unpaid:'ลาตัดเงิน'
    };
    const leaveOrder = ['annual','sick','personal','personal_special','maternity','ordain','military','marriage','work_injury','unpaid'];

    const usersR = await pool.query(
      'SELECT id, username, name, dept, start_date FROM users ORDER BY dept, name'
    );
    const users = usersR.rows;

    const year = new Date().getFullYear();

    // ดึง quotas ทุกปี (annual leave สะสมข้ามปีได้ ต้องรวมทุก leave_year)
    const quotasR = await pool.query(
      `SELECT user_id, leave_type, SUM(quota) as quota, SUM(used_hours) as used_hours
       FROM leave_quotas
       GROUP BY user_id, leave_type`
    );
    const quotas = quotasR.rows;

    // ดึง used hours เฉพาะที่ "อนุมัติแล้ว" เท่านั้น
    const usedR = await pool.query(
      `SELECT user_id, leave_type, SUM(hours) as total_hours
       FROM leave_requests
       WHERE status = 'approved'
       GROUP BY user_id, leave_type`
    );
    const usedMap = {};
    usedR.rows.forEach(r => {
      if (!usedMap[r.user_id]) usedMap[r.user_id] = {};
      usedMap[r.user_id][r.leave_type] = parseFloat(r.total_hours||0);
    });

    const wb = XLSX.utils.book_new();

    // ===== Header rows =====
    const today = new Date().toLocaleDateString('th-TH', { year:'numeric', month:'long', day:'numeric' });
    const rows = [];

    rows.push([`รายงานวันลาคงเหลือ ประจำปี ${year + 543}`]);
    rows.push([`ณ วันที่ ${today}`]);
    rows.push([]);

    // Column headers
    const typeHeaders = leaveOrder.map(t => LEAVE_LABEL[t]);
    rows.push(['ลำดับ','รหัส','ชื่อ-นามสกุล','แผนก', ...typeHeaders.flatMap(h=>[h+' (โควต้า)', h+' (ใช้ไป)', h+' (คงเหลือ)'])]);

    let seq = 1;
    for (const u of users) {
      const row = [seq++, u.username, u.name, u.dept];
      for (const lt of leaveOrder) {
        const q = quotas.find(q => q.user_id===u.id && q.leave_type===lt);
        const quotaH  = q ? parseFloat(q.quota) : 0;
        const usedH   = (usedMap[u.id]||{})[lt] || 0;
        const remainH = Math.max(0, quotaH - usedH);
        row.push(
          Math.round(quotaH /WH*100)/100,
          Math.round(usedH  /WH*100)/100,
          Math.round(remainH/WH*100)/100
        );
      }
      rows.push(row);
    }

    rows.push([]);
    rows.push(['* หน่วย: วัน  |  เวลาทำงาน 8.17 ชม./วัน  |  ข้อมูล ณ วันที่ออกรายงาน']);

    const ws = XLSX.utils.aoa_to_sheet(rows);

    // Column widths
    ws['!cols'] = [
      {wch:6},{wch:10},{wch:22},{wch:12},
      ...leaveOrder.flatMap(()=>[{wch:12},{wch:10},{wch:10}])
    ];

    // Merge title rows
    const lastCol = 3 + leaveOrder.length * 3;
    ws['!merges'] = [
      { s:{r:0,c:0}, e:{r:0,c:lastCol} },
      { s:{r:1,c:0}, e:{r:1,c:lastCol} },
    ];

    XLSX.utils.book_append_sheet(wb, ws, 'วันลาคงเหลือ');

    // ===== Sheet 2: ตารางสรุปสั้น (คงเหลืออย่างเดียว) =====
    const shortRows = [];
    shortRows.push([`สรุปวันลาคงเหลือ ปี ${year + 543}`]);
    shortRows.push([]);
    shortRows.push(['ลำดับ','รหัส','ชื่อ-นามสกุล','แผนก',
      'พักร้อน (วัน)','ลาป่วย (วัน)','ลากิจ (วัน)','รวมคงเหลือ (วัน)']);

    let seq2 = 1;
    for (const u of users) {
      const getRemain = (lt) => {
        const q = quotas.find(q => q.user_id===u.id && q.leave_type===lt);
        const quotaH = q ? parseFloat(q.quota) : 0;
        const usedH  = (usedMap[u.id]||{})[lt] || 0;
        return Math.max(0, Math.round((quotaH - usedH)/WH*100)/100);
      };
      const ann  = getRemain('annual');
      const sick = getRemain('sick');
      const pers = getRemain('personal');
      shortRows.push([seq2++, u.username, u.name, u.dept, ann, sick, pers, ann+sick+pers]);
    }
    shortRows.push([]);
    shortRows.push(['* หน่วย: วัน (1 วัน = 8.17 ชม.)']);

    const ws2 = XLSX.utils.aoa_to_sheet(shortRows);
    ws2['!cols'] = [{wch:6},{wch:10},{wch:22},{wch:12},{wch:14},{wch:14},{wch:12},{wch:16}];
    ws2['!merges'] = [{ s:{r:0,c:0}, e:{r:0,c:7} }];
    XLSX.utils.book_append_sheet(wb, ws2, 'สรุปสั้น');

    const buf = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
    const filename = `leave_balance_${year}_${new Date().toISOString().split('T')[0]}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ======== GET /api/admin/leave-report-excel ========
app.get('/api/admin/leave-report-excel', requireLogin, requireAdmin, async (req, res) => {
  try {
    const XLSX = require('xlsx');
    const WH = WORK_HOURS_PER_DAY;

    // ดึงข้อมูลทั้งหมด
    const usersR = await pool.query(
      'SELECT id, username, name, dept FROM users ORDER BY dept, name'
    );
    const users = usersR.rows;

    const leavesR = await pool.query(
      `SELECT lr.*, u.name as uname, u.dept
       FROM leave_requests lr
       JOIN users u ON lr.user_id = u.id
       ORDER BY u.dept, u.name, lr.start_datetime`
    );
    const leaves = leavesR.rows;

    const quotasR = await pool.query(
      `SELECT * FROM leave_quotas ORDER BY user_id, leave_year, leave_type`
    );
    const quotas = quotasR.rows;

    const LEAVE_LABEL = {
      sick:'ลาป่วย', annual:'ลาพักร้อน', personal:'ลากิจจำเป็น',
      personal_special:'ลากิจพิเศษ', maternity:'ลาคลอด', ordain:'ลาบวช',
      military:'ลาราชการทหาร', marriage:'ลาสมรส',
      work_injury:'ลาป่วยเนื่องจากงาน', unpaid:'ลาตัดเงิน'
    };
    const STATUS_LABEL = { pending:'รออนุมัติ', approved:'อนุมัติ', rejected:'ปฏิเสธ' };

    const wb = XLSX.utils.book_new();

    // ===== SHEET 1: สรุปรายบุคคล =====
    const summaryRows = [];
    summaryRows.push([
      'รหัสพนักงาน','ชื่อ-นามสกุล','แผนก','ประเภทการลา',
      'โควต้า (วัน)','โควต้า (ชม.)',
      'ใช้ไป (วัน)','ใช้ไป (ชม.)',
      'คงเหลือ (วัน)','คงเหลือ (ชม.)',
      'จำนวนใบลา'
    ]);

    for (const u of users) {
      const uLeaves = leaves.filter(l => l.user_id === u.id && l.status !== 'rejected');
      const uQuotas = quotas.filter(q => q.user_id === u.id);
      const leaveTypes = [...new Set(uLeaves.map(l => l.leave_type))];

      if (leaveTypes.length === 0) {
        summaryRows.push([u.username, u.name, u.dept, '-', 0,0,0,0,0,0,0]);
        continue;
      }

      for (const lt of leaveTypes) {
        const typeLeaves = uLeaves.filter(l => l.leave_type === lt);
        const usedHours = typeLeaves.reduce((s,l) => s + parseFloat(l.hours||0), 0);
        const q = uQuotas.find(q => q.leave_type === lt);
        const quotaH = q ? parseFloat(q.quota) : 0;
        const remainH = Math.max(0, quotaH - usedHours);

        summaryRows.push([
          u.username, u.name, u.dept,
          LEAVE_LABEL[lt] || lt,
          Math.round(quotaH/WH*100)/100,
          Math.round(quotaH*100)/100,
          Math.round(usedHours/WH*100)/100,
          Math.round(usedHours*100)/100,
          Math.round(remainH/WH*100)/100,
          Math.round(remainH*100)/100,
          typeLeaves.length
        ]);
      }
    }

    const ws1 = XLSX.utils.aoa_to_sheet(summaryRows);
    ws1['!cols'] = [9,20,12,18,12,12,12,12,12,12,10].map(w=>({wch:w}));
    XLSX.utils.book_append_sheet(wb, ws1, 'สรุปรายบุคคล');

    // ===== SHEET 2: รายละเอียดใบลา =====
    const detailRows = [];
    detailRows.push([
      'รหัสพนักงาน','ชื่อ-นามสกุล','แผนก','เลขใบลา','ประเภท','สถานะ',
      'วันเริ่มลา','เวลาเริ่ม','วันสิ้นสุด','เวลาสิ้นสุด',
      'จำนวน (ชม.)','จำนวน (วัน)','เหตุผล'
    ]);

    const userMap = {};
    users.forEach(u => userMap[u.id] = u);

    for (const l of leaves) {
      const u = userMap[l.user_id] || {};
      const s = fmtThaiDateTime(l.start_datetime);
      const e = fmtThaiDateTime(l.end_datetime);
      detailRows.push([
        u.username||'', l.uname, l.dept,
        l.leave_no,
        LEAVE_LABEL[l.leave_type] || l.leave_type,
        STATUS_LABEL[l.status] || l.status,
        s.date, s.time, e.date, e.time,
        Math.round(parseFloat(l.hours||0)*100)/100,
        Math.round(parseFloat(l.days||0)*100)/100,
        l.reason||''
      ]);
    }

    const ws2 = XLSX.utils.aoa_to_sheet(detailRows);
    ws2['!cols'] = [9,20,12,14,18,10,12,8,12,8,10,8,30].map(w=>({wch:w}));
    XLSX.utils.book_append_sheet(wb, ws2, 'รายละเอียดใบลา');

    // ===== SHEET 3: เปรียบเทียบก่อน-หลัง (จำลอง) =====
    const compareRows = [];
    compareRows.push([
      'ชื่อ-นามสกุล','แผนก','ประเภทการลา',
      'โควต้าเริ่มต้น (วัน)','ใช้ไปทั้งหมด (วัน)','คงเหลือ (วัน)',
      '% ที่ใช้ไป'
    ]);

    for (const u of users) {
      const uLeaves = leaves.filter(l => l.user_id===u.id && l.status!=='rejected');
      const uQuotas = quotas.filter(q => q.user_id===u.id);
      const allTypes = [...new Set([...uQuotas.map(q=>q.leave_type),...uLeaves.map(l=>l.leave_type)])];

      for (const lt of allTypes) {
        const q = uQuotas.find(q=>q.leave_type===lt);
        const usedH = uLeaves.filter(l=>l.leave_type===lt).reduce((s,l)=>s+parseFloat(l.hours||0),0);
        const quotaH = q ? parseFloat(q.quota) : 0;
        const remainH = Math.max(0, quotaH - usedH);
        const pct = quotaH > 0 ? Math.round(usedH/quotaH*1000)/10 : 0;

        compareRows.push([
          u.name, u.dept, LEAVE_LABEL[lt]||lt,
          Math.round(quotaH/WH*100)/100,
          Math.round(usedH/WH*100)/100,
          Math.round(remainH/WH*100)/100,
          pct + '%'
        ]);
      }
    }

    const ws3 = XLSX.utils.aoa_to_sheet(compareRows);
    ws3['!cols'] = [20,12,18,16,16,14,10].map(w=>({wch:w}));
    XLSX.utils.book_append_sheet(wb, ws3, 'ก่อน-หลังการลา');

    const buf = XLSX.write(wb, { type:'buffer', bookType:'xlsx' });
    const filename = `leave_report_${new Date().toISOString().split('T')[0]}.xlsx`;
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(buf);
  } catch(e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

// ======== TEMP: RESET DATA (admin only) ========
app.post('/api/admin/reset-leave', requireLogin, requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM leave_requests');
    await pool.query('DELETE FROM leave_quotas');
    await pool.query('DELETE FROM annual_leave_log');
    res.json({ ok: true, message: 'ล้างข้อมูลการลาทั้งหมดสำเร็จ (พนักงานยังอยู่)' });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/reset-bookings', requireLogin, requireAdmin, async (req, res) =>  {
  try {
    await pool.query('DELETE FROM bookings');
    res.json({ ok: true, message: 'ล้างข้อมูลการจองห้องประชุมทั้งหมดสำเร็จ' });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/reset-data', requireLogin, requireAdmin, async (req, res) => {
  try {
    await pool.query('DELETE FROM leave_requests');
    await pool.query('DELETE FROM leave_quotas');
    await pool.query('DELETE FROM annual_leave_log');
    await pool.query('DELETE FROM users WHERE username != $1', ['admin']);
    res.json({ ok: true, message: 'ล้างข้อมูลสำเร็จ: ลบพนักงานทั้งหมด (ยกเว้น admin) + ข้อมูลการลาทั้งหมด' });
  } catch(e) {
    res.status(500).json({ error: e.message });
  }
});

// ======== ATTENDANCE (เช็คอิน-เอาท์ พนักงานหลายสาขา) ========
async function canViewAttendanceOf(viewerId, viewerRole, targetUserId) {
  if (viewerRole === 'admin') return true;
  if (viewerId === targetUserId) return true;
  const r = await pool.query('SELECT manager_id FROM users WHERE id=$1', [targetUserId]);
  return r.rows[0]?.manager_id === viewerId;
}

// -- Admin: จัดการสาขา (ชื่อ + พิกัด + รัศมีที่ยอมรับ) --
app.get('/api/admin/work-sites', requireLogin, requireAdmin, async (req, res) => {
  const r = await pool.query('SELECT * FROM work_sites ORDER BY name');
  res.json(r.rows);
});
app.post('/api/admin/work-sites', requireLogin, requireAdmin, async (req, res) => {
  const { name, lat, lng, radius_m } = req.body;
  if (!name || lat === undefined || lng === undefined) return res.status(400).json({ error: 'กรอกข้อมูลให้ครบ' });
  await pool.query('INSERT INTO work_sites (name,lat,lng,radius_m) VALUES ($1,$2,$3,$4)', [name, lat, lng, radius_m || 300]);
  res.json({ ok: true });
});
app.put('/api/admin/work-sites/:id', requireLogin, requireAdmin, async (req, res) => {
  const { name, lat, lng, radius_m } = req.body;
  await pool.query('UPDATE work_sites SET name=$1,lat=$2,lng=$3,radius_m=$4 WHERE id=$5', [name, lat, lng, radius_m || 300, req.params.id]);
  res.json({ ok: true });
});
app.delete('/api/admin/work-sites/:id', requireLogin, requireAdmin, async (req, res) => {
  await pool.query('DELETE FROM work_sites WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// -- Employee: เช็คอิน / เช็คเอาท์ --
async function recordAttendance(req, res, type) {
  try {
    const uid = req.session.user.id;
    const userR = await pool.query('SELECT attendance_tracking, attendance_site_id FROM users WHERE id=$1', [uid]);
    const user = userR.rows[0];
    if (!user || !user.attendance_tracking)
      return res.status(403).json({ error: 'บัญชีนี้ไม่ได้เปิดใช้งานระบบเช็คอิน-เอาท์' });

    const { lat, lng, note } = req.body;
    if (lat === undefined || lng === undefined)
      return res.status(400).json({ error: 'ไม่พบพิกัด GPS กรุณาอนุญาตการเข้าถึงตำแหน่งของเบราว์เซอร์' });
    const latN = parseFloat(lat), lngN = parseFloat(lng);

    let distance_m = null, within_radius = null, site_id = null, site_name = null;
    if (user.attendance_site_id) {
      const siteR = await pool.query('SELECT * FROM work_sites WHERE id=$1', [user.attendance_site_id]);
      const site = siteR.rows[0];
      if (site) {
        distance_m = haversineMeters(latN, lngN, parseFloat(site.lat), parseFloat(site.lng));
        within_radius = distance_m <= site.radius_m;
        site_id = site.id;
        site_name = site.name;
      }
    }

    await pool.query(
      `INSERT INTO attendance_logs (user_id,type,lat,lng,distance_m,within_radius,site_id,site_name,photo_data,mime_type,note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [uid, type, latN, lngN, distance_m, within_radius, site_id, site_name,
       req.file ? req.file.buffer : null, req.file ? req.file.mimetype : null, note || null]
    );
    res.json({ ok: true, within_radius, distance_m: distance_m !== null ? Math.round(distance_m) : null, site_name });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
}
app.post('/api/attendance/check-in', requireLogin, docUpload.single('photo'), (req, res) => recordAttendance(req, res, 'in'));
app.post('/api/attendance/check-out', requireLogin, docUpload.single('photo'), (req, res) => recordAttendance(req, res, 'out'));

app.get('/api/attendance/today', requireLogin, async (req, res) => {
  // logged_at เก็บเป็น "เวลาไทยตรงๆ" อยู่แล้ว (ดู schema: NOW() AT TIME ZONE 'Asia/Bangkok')
  // ให้ Postgres format เป็น string ตรงๆ แทนที่จะปล่อยให้ pg parse เป็น JS Date object
  // (การ parse ของ pg/JS ขึ้นกับ timezone ของ Node process ซึ่งไม่แน่นอนบน Railway)
  const r = await pool.query(
    `SELECT id, type, to_char(logged_at,'YYYY-MM-DD"T"HH24:MI:SS') as logged_at,
            within_radius, distance_m, site_name, note
     FROM attendance_logs WHERE user_id=$1 AND logged_at::date=$2 ORDER BY logged_at`,
    [req.session.user.id, thaiTodayStr()]
  );
  res.json(r.rows);
});

app.get('/api/attendance/photo/:id', requireLogin, async (req, res) => {
  const r = await pool.query('SELECT photo_data, mime_type, user_id FROM attendance_logs WHERE id=$1', [req.params.id]);
  const log = r.rows[0];
  if (!log || !log.photo_data) return res.status(404).end();
  const me = req.session.user;
  if (!(await canViewAttendanceOf(me.id, me.role, log.user_id))) return res.status(403).end();
  res.set('Content-Type', log.mime_type || 'image/jpeg');
  res.send(log.photo_data);
});

// -- รายงาน: admin เห็นทุกคน, หัวหน้าเห็นเฉพาะตัวเอง+ลูกทีมตรง --
app.get('/api/attendance/report', requireLogin, async (req, res) => {
  const me = req.session.user;
  const isAdmin = me.role === 'admin';
  const from = req.query.from || thaiTodayStr();
  const to = req.query.to || from;
  const scope = isAdmin ? '' : 'AND (al.user_id=$3 OR u.manager_id=$3)';
  const params = isAdmin ? [from, to] : [from, to, me.id];

  // ดึง logged_at เป็น string ("YYYY-MM-DDTHH:MM:SS") ตรงๆ จาก Postgres แทนการปล่อยให้ pg
  // parse เป็น JS Date object ซึ่งตีความ timezone ต่างกันได้ตาม Node process — ใช้ string ล้วนๆ
  // ในการจัดกลุ่ม/เทียบเวลา จะได้ไม่ขึ้นกับ timezone ของเครื่องที่รัน server เลย
  const r = await pool.query(
    `SELECT al.id, al.user_id, al.type, to_char(al.logged_at,'YYYY-MM-DD"T"HH24:MI:SS') as logged_at,
            al.within_radius, al.distance_m, al.site_name, al.note,
            u.name as user_name, u.dept, u.work_schedule
     FROM attendance_logs al JOIN users u ON al.user_id=u.id
     WHERE al.logged_at::date BETWEEN $1 AND $2 ${scope}
     ORDER BY al.user_id, al.logged_at`,
    params
  );

  // จัดกลุ่มเป็นรายวันต่อคน: หา check-in แรกสุด, check-out ล่าสุด, คำนวณชั่วโมงทำงาน + สถานะมาสาย
  const groups = {};
  for (const row of r.rows) {
    const dateKey = row.logged_at.slice(0, 10);
    const key = `${row.user_id}_${dateKey}`;
    if (!groups[key]) groups[key] = { user_id: row.user_id, user_name: row.user_name, dept: row.dept, work_schedule: row.work_schedule, date: dateKey, checkIn: null, checkOut: null, logs: [] };
    groups[key].logs.push(row);
    if (row.type === 'in' && (!groups[key].checkIn || row.logged_at < groups[key].checkIn.logged_at)) groups[key].checkIn = row;
    if (row.type === 'out' && (!groups[key].checkOut || row.logged_at > groups[key].checkOut.logged_at)) groups[key].checkOut = row;
  }

  const result = Object.values(groups).map(g => {
    let hours = null, late = false;
    const sch = SCHEDULES[g.work_schedule] || SCHEDULES.office;
    if (g.checkIn) {
      late = hhmmToMinutes(g.checkIn.logged_at) > (sch.start.h * 60 + sch.start.m);
    }
    if (g.checkIn && g.checkOut) {
      hours = (parseThaiLocalAsUTC(g.checkOut.logged_at) - parseThaiLocalAsUTC(g.checkIn.logged_at)) / 3600000;
    }
    return {
      user_id: g.user_id, user_name: g.user_name, dept: g.dept, date: g.date,
      check_in: g.checkIn ? g.checkIn.logged_at : null,
      check_out: g.checkOut ? g.checkOut.logged_at : null,
      check_in_within_radius: g.checkIn ? g.checkIn.within_radius : null,
      check_out_within_radius: g.checkOut ? g.checkOut.within_radius : null,
      hours: hours !== null ? Math.round(hours * 100) / 100 : null,
      late,
      logs: g.logs.map(l => ({ id: l.id, type: l.type, logged_at: l.logged_at, within_radius: l.within_radius, distance_m: l.distance_m, site_name: l.site_name, note: l.note })),
    };
  }).sort((a, b) => (a.date === b.date ? a.user_name.localeCompare(b.user_name) : b.date.localeCompare(a.date)));

  res.json(result);
});

// ======== DATABASE BACKUP (admin ดาวน์โหลดเอง — Railway Postgres ไม่มี backup อัตโนมัติในตัว) ========
function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (Buffer.isBuffer(v)) return `'\\x${v.toString('hex')}'`;
  if (v instanceof Date) return `'${v.toISOString()}'`;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'object') return `'${JSON.stringify(v).replace(/'/g, "''")}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}
// สร้าง SQL ที่มีแต่ INSERT (ไม่มี CREATE TABLE) เพราะ schema ถูกสร้างอัตโนมัติโดย initDB() อยู่แล้วทุกครั้งที่ deploy
// วิธีกู้คืน: deploy แอปไปยัง DB ว่างใหม่ (initDB() จะสร้างตารางให้) แล้วรันไฟล์นี้ผ่าน psql
async function generateBackupSQL() {
  const tablesR = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY tablename`);
  // user_sessions เป็นข้อมูลชั่วคราว (session ที่ล็อกอินอยู่) ไม่ควรอยู่ในไฟล์ backup ที่ส่งทางอีเมล
  const tables = tablesR.rows.map(r => r.tablename).filter(t => t !== 'user_sessions');

  let sql = `-- EARTH Intranet backup -- ${new Date().toISOString()}\n`;
  sql += `-- Restore: deploy the app against an empty DB first (initDB() creates the schema), then run this file via psql.\n`;
  sql += `SET session_replication_role = replica;\nBEGIN;\n\n`;

  for (const table of tables) {
    const rowsR = await pool.query(`SELECT * FROM "${table}"`);
    if (!rowsR.rows.length) continue;
    const cols = Object.keys(rowsR.rows[0]);
    const colList = cols.map(c => `"${c}"`).join(',');
    sql += `-- ${table} (${rowsR.rows.length} rows)\n`;
    for (const row of rowsR.rows) {
      sql += `INSERT INTO "${table}" (${colList}) VALUES (${cols.map(c => sqlLiteral(row[c])).join(',')});\n`;
    }
    sql += `\n`;
  }

  // reset SERIAL sequences to MAX(id) so the app's next INSERT after a restore doesn't collide with restored rows
  const seqR = await pool.query(`
    SELECT table_name, column_name, column_default FROM information_schema.columns
    WHERE table_schema='public' AND column_default LIKE 'nextval(%'
  `);
  for (const row of seqR.rows) {
    const m = row.column_default.match(/nextval\('([^']+)'/);
    if (!m) continue;
    sql += `SELECT setval('${m[1]}', COALESCE((SELECT MAX("${row.column_name}") FROM "${row.table_name}"), 1));\n`;
  }

  sql += `\nCOMMIT;\nSET session_replication_role = DEFAULT;\n`;
  return sql;
}
// การสำรองข้อมูลทำด้วยมือ: admin กดปุ่ม "ดาวน์โหลดไฟล์สำรอง" ในหน้าจัดการข้อมูลระบบ แล้วเก็บไฟล์ไว้เอง (ไม่มีการส่งอีเมลอัตโนมัติ)
// การดาวน์โหลดแต่ละครั้งบันทึกลง backup_log เพื่อแสดง "สำรองล่าสุดเมื่อไร" และเตือนเมื่อนานเกิน 7 วัน
async function logBackup(trigger, ok, sizeBytes, error) {
  try {
    await pool.query('INSERT INTO backup_log (trigger, ok, size_kb, error) VALUES ($1,$2,$3,$4)',
      [trigger, ok, sizeBytes == null ? null : Math.round(sizeBytes / 1024), error ? String(error).slice(0, 500) : null]);
  } catch (e) { console.error('backup_log write failed:', e.message); }
}
app.get('/api/admin/backup-download', requireLogin, requireAdmin, async (req, res) => {
  try {
    const gz = zlib.gzipSync(Buffer.from(await generateBackupSQL(), 'utf8'));
    await logBackup('download', true, gz.length, null);
    const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-');
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="intranet-backup-${stamp}.sql.gz"`);
    res.send(gz);
  } catch (e) {
    await logBackup('download', false, null, e.message);
    console.error('Backup download failed:', e.message);
    res.status(500).json({ error: 'สร้างไฟล์สำรองไม่สำเร็จ: ' + e.message });
  }
});
app.get('/api/admin/backup-status', requireLogin, requireAdmin, async (req, res) => {
  const r = await pool.query(`SELECT to_char(run_at,'YYYY-MM-DD HH24:MI') AS t, size_kb,
    EXTRACT(EPOCH FROM ((NOW() AT TIME ZONE 'Asia/Bangkok') - run_at))/86400 AS age_days
    FROM backup_log WHERE ok ORDER BY id DESC LIMIT 1`);
  const row = r.rows[0];
  res.json(row ? { last_ok: row.t, size_kb: row.size_kb, age_days: Number(row.age_days) } : { last_ok: null, size_kb: null, age_days: null });
});

// error middleware กลาง: คืน JSON แทนหน้า error ของ Express และไม่เปิดเผย stack/ข้อความภายในกับผู้ใช้
app.use((err, req, res, next) => {
  console.error('Route error:', req.method, req.originalUrl, err);
  if (res.headersSent) return next(err);
  const status = err.status || err.statusCode || (err.name === 'MulterError' ? 400 : 500);
  res.status(status).json({ error: status < 500 ? err.message : 'เกิดข้อผิดพลาดภายในระบบ กรุณาลองใหม่อีกครั้ง' });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log('Intranet running on port', PORT));
