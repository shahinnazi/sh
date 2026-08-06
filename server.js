/* شرخر — سرور کامل: نیروها، کارفرما، نظرات، درخواست کاری، پرداخت، پیامک، مدیریت، بازیابی رمز، تأیید شماره */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); }
catch { console.error('❌ Node.js نسخهٔ 22+ لازم است.'); process.exit(1); }

function loadEnv() {
  const p = path.join(__dirname, '.env'); if (!fs.existsSync(p)) return;
  fs.readFileSync(p, 'utf8').split('\n').forEach(line => {
    line = line.trim(); if (!line || line.startsWith('#')) return;
    const i = line.indexOf('='); if (i < 0) return;
    const k = line.slice(0, i).trim(); let v = line.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[k] === undefined) process.env[k] = v;
  });
}
loadEnv();

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'sharkhar.db');
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
const LOG_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function log(msg, level = 'INFO') {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
  console.log(line);
  try { if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true }); fs.appendFileSync(path.join(LOG_DIR, `server-${new Date().toISOString().slice(0,10)}.log`), line + '\n'); } catch {}
}

const db = new DatabaseSync(DB_FILE);
db.exec('PRAGMA journal_mode = WAL;');
const Q = { all: (s, ...p) => db.prepare(s).all(...p), get: (s, ...p) => db.prepare(s).get(...p), run: (s, ...p) => db.prepare(s).run(...p) };
const jparse = (s, d) => { try { return s == null ? d : JSON.parse(s); } catch { return d; } };

/* ════ درگاه زیبال ════ */
const ZIBAL = { MERCHANT: process.env.ZIBAL_MERCHANT || 'zibal', API: 'https://gateway.zibal.ir', START: 'https://gateway.zibal.ir/start/', CALLBACK_URL: process.env.ZIBAL_CALLBACK_URL || `http://localhost:${PORT}/pay/callback` };
async function requestPaymentGateway(amountToman, description, orderId) {
  const amountRial = amountToman * 10;
  if (ZIBAL.MERCHANT && ZIBAL.MERCHANT !== 'zibal') {
    try {
      const r = await fetch(ZIBAL.API + '/v1/request', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ merchant_id: ZIBAL.MERCHANT, amount: amountRial, callback_url: ZIBAL.CALLBACK_URL, description, order_id: orderId }) });
      const j = await r.json();
      if (j.data && j.data.code === 100) return { ok: true, trackId: String(j.data.authority), paymentUrl: ZIBAL.START + j.data.authority };
      return { ok: false, error: 'خطای درگاه پرداخت' };
    } catch { return { ok: false, error: 'اتصال به درگاه ممکن نشد' }; }
  }
  return { ok: true, trackId: 'TEST-' + crypto.randomBytes(6).toString('hex'), paymentUrl: '/pay/start/TEST-' + crypto.randomBytes(6).toString('hex'), simulated: true };
}
async function verifyPaymentGateway(trackId, amount) {
  if (ZIBAL.MERCHANT && ZIBAL.MERCHANT !== 'zibal') {
    try {
      const r = await fetch(ZIBAL.API + '/v1/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ merchant_id: ZIBAL.MERCHANT, authority: trackId, amount: amount * 10 }) });
      const j = await r.json();
      if (j.data && j.data.code === 100) return { ok: true, refId: String(j.data.ref_id || trackId) };
      return { ok: false };
    } catch { return { ok: false }; }
  }
  return { ok: true, refId: 'TEST-' + Date.now() };
}

/* ════ ملی‌پیامک ════ */
const MELIPAYAMAK = { USERNAME: process.env.MELIPAYAMAK_USERNAME || '', PASSWORD: process.env.MELIPAYAMAK_PASSWORD || '', FROM: process.env.MELIPAYAMAK_FROM || '', API: 'https://restfulsms.com/api' };
const smsReady = () => !!(MELIPAYAMAK.USERNAME && MELIPAYAMAK.PASSWORD && MELIPAYAMAK.FROM);
async function sendSms(to, text) {
  if (!smsReady()) { log(`[پیامک آزمایشی] به ${to}: ${text}`); return { ok: true, simulated: true }; }
  try {
    const r = await fetch(MELIPAYAMAK.API + '/MessageSend', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Basic ' + Buffer.from(MELIPAYAMAK.USERNAME + ':' + MELIPAYAMAK.PASSWORD).toString('base64') }, body: JSON.stringify({ From: MELIPAYAMAK.FROM, To: to, Text: text }) });
    const j = await r.json(); return { ok: !j.IsError };
  } catch { return { ok: false }; }
}
function logSms(to, text, type) { Q.run('INSERT INTO smslog (toPhone,text,type,createdAt) VALUES (?,?,?,?)', to, text, type, new Date().toISOString()); }

app.use(express.json({ limit: '10mb' }));
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); next(); });

const normDigits = s => String(s).replace(/[۰-۹]/g, d => '۰۱۲۳۴۵۶۷۸۹'.indexOf(d)).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const hashPass = p => { const s = crypto.randomBytes(8).toString('hex'); return s + ':' + crypto.scryptSync(p, s, 64).toString('hex'); };
const verifyPass = (p, rec) => { if (!rec) return false; const [s, h] = rec.split(':'); return crypto.timingSafeEqual(Buffer.from(h, 'hex'), crypto.scryptSync(p, s, 64)); };
const bearer = req => (req.headers.authorization || '').replace('Bearer ', '');
function saveMedia(dataUrl) {
  const m = /^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/.exec(dataUrl || '');
  if (!m) throw new Error('فرمت تصویر نامعتبر است');
  if (m[2].length > 5000000) throw new Error('حجم تصویر زیاد است');
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const name = Date.now() + '-' + crypto.randomBytes(3).toString('hex') + '.' + (m[1] === 'png' ? 'png' : 'jpg');
  fs.writeFileSync(path.join(UPLOAD_DIR, name), Buffer.from(m[2], 'base64'));
  return '/uploads/' + name;
}

const auth = (req, res, next) => {
  const uid = db.prepare('SELECT userId FROM tokens WHERE token=?').get(bearer(req));
  if (!uid) return res.status(401).json({ error: 'ابتدا وارد شوید' });
  req.user = mapUser(db.prepare('SELECT * FROM users WHERE id=?').get(uid.userId));
  if (!req.user) return res.status(401).json({ error: 'نشست منقضی شده است' });
  next();
};
const admin = (req, res, next) => auth(req, res, () => { if (req.user.role !== 'admin') return res.status(403).json({ error: 'دسترسی مدیر لازم است' }); next(); });
const perm = p => (req, res, next) => admin(req, res, () => { if (req.user.super || (req.user.perms || []).includes('all') || (req.user.perms || []).includes(p)) return next(); res.status(403).json({ error: 'دسترسی به این بخش را ندارید' }); });
const superOnly = (req, res, next) => admin(req, res, () => { if (req.user.super) return next(); res.status(403).json({ error: 'فقط مدیر ارشد' }); });

function mapProvider(r) { if (!r) return null; return { ...r, st: r.st || 'on', cats: jparse(r.cats, []), gallery: jparse(r.gallery, []), verified: !!r.verified }; }
function mapUser(r) { if (!r) return null; return { ...r, super: !!r.super, perms: jparse(r.perms, []) }; }
function mapRequest(r) { if (!r) return null; return { ...r, urgent: !!r.urgent, special: !!r.special, bold: !!r.bold }; }
function getProviderRating(pid) {
  const r = db.prepare('SELECT AVG(rating) avg, COUNT(*) cnt FROM reviews WHERE providerId=? AND status=?').get(pid, 'approved');
  return { avg: r && r.avg ? Math.round(r.avg * 10) / 10 : 0, cnt: r.cnt || 0 };
}
function providerWithRating(p) { const rt = getProviderRating(p.id); return { ...p, rating: rt.avg, reviewCount: rt.cnt }; }

function initSchema() {
  db.exec(`
  CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT UNIQUE, role TEXT, super INTEGER DEFAULT 0, perms TEXT DEFAULT '[]', pass TEXT, createdAt TEXT);
  CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, userId INTEGER);
  CREATE TABLE IF NOT EXISTS providers (id INTEGER PRIMARY KEY AUTOINCREMENT, ownerId INTEGER, name TEXT, cats TEXT, prov TEXT, city TEXT, exp INTEGER DEFAULT 0, price INTEGER DEFAULT 0, age INTEGER, height INTEGER, weight INTEGER, img TEXT, gallery TEXT DEFAULT '[]', desc TEXT, phone TEXT, tg TEXT, badge TEXT, verified INTEGER DEFAULT 0, st TEXT DEFAULT 'on', createdAt TEXT);
  CREATE TABLE IF NOT EXISTS requests (id INTEGER PRIMARY KEY AUTOINCREMENT, ownerId INTEGER, title TEXT, cat TEXT, city TEXT, budget INTEGER DEFAULT 0, urgent INTEGER DEFAULT 0, special INTEGER DEFAULT 0, bold INTEGER DEFAULT 0, ladderUntil INTEGER DEFAULT 0, phone TEXT, tg TEXT, desc TEXT, status TEXT DEFAULT 'pending', createdAt TEXT);
  CREATE TABLE IF NOT EXISTS profileReqs (id INTEGER PRIMARY KEY AUTOINCREMENT, providerId INTEGER, providerName TEXT, type TEXT, payload TEXT, status TEXT DEFAULT 'pending', createdAt TEXT);
  CREATE TABLE IF NOT EXISTS badgereqs (id INTEGER PRIMARY KEY AUTOINCREMENT, providerId INTEGER, providerName TEXT, badge TEXT, amount INTEGER, status TEXT DEFAULT 'pending', createdAt TEXT);
  CREATE TABLE IF NOT EXISTS payments (id INTEGER PRIMARY KEY AUTOINCREMENT, trackId TEXT, amount INTEGER, description TEXT, status TEXT DEFAULT 'pending', refId TEXT, phone TEXT, meta TEXT, createdAt TEXT);
  CREATE TABLE IF NOT EXISTS support (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, phone TEXT, text TEXT, status TEXT DEFAULT 'new', createdAt TEXT);
  CREATE TABLE IF NOT EXISTS smslog (id INTEGER PRIMARY KEY AUTOINCREMENT, toPhone TEXT, text TEXT, type TEXT, createdAt TEXT);
  CREATE TABLE IF NOT EXISTS reviews (id INTEGER PRIMARY KEY AUTOINCREMENT, providerId INTEGER, providerName TEXT, reviewerName TEXT, reviewerPhone TEXT, rating INTEGER, text TEXT, status TEXT DEFAULT 'pending', createdAt TEXT);
  CREATE TABLE IF NOT EXISTS jobrequests (id INTEGER PRIMARY KEY AUTOINCREMENT, adId INTEGER, adTitle TEXT, providerId INTEGER, providerName TEXT, providerPhone TEXT, providerTg TEXT, message TEXT, status TEXT DEFAULT 'pending', rating INTEGER, createdAt TEXT);
  CREATE TABLE IF NOT EXISTS smsCodes (phone TEXT PRIMARY KEY, code TEXT, exp INTEGER);
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
  `);
  try { db.exec("ALTER TABLE providers ADD COLUMN st TEXT DEFAULT 'on'"); } catch {}
}

let settings;
function defaultSettings() {
  return {
    vipFee: 1000000,
    badges: { 'نیروی ویژه': 500000, 'نیروی باسابقه': 300000, 'همکار اصلی': 800000 },
    adPrices: { bold: 50000, special: 100000, urgent: 30000, ladder: 200000 },
    adminPhones: [],
    notifSettings: {
      vip: true, badge: true, request: true, support: true, review: true, edit: true,
      forceRegister: true, forceApproved: true, forceRejected: true,
      userLogin: false, userSignup: true,
      jobRequested: true, jobAccepted: true, jobCompleted: true,
      passwordChanged: true, phoneVerified: true
    },
    ticker: ['به شرخر خوش آمدید']
  };
}
function loadSettings() { const row = db.prepare("SELECT value FROM kv WHERE key='settings'").get(); settings = row ? { ...defaultSettings(), ...jparse(row.value, {}) } : defaultSettings(); }
function persistSettings() { db.prepare("INSERT INTO kv(key,value) VALUES('settings',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(settings)); }

async function notifyAdmins(event, text) {
  if (settings.notifSettings && settings.notifSettings[event] === false) return;
  for (const ph of (settings.adminPhones || [])) { await sendSms(ph, text); logSms(ph, text, 'مدیر-' + event); }
}

function seedData() {
  const provs = [
    ['آرمان رستمی', ['بادیگارد', 'اسکورت'], 'تهران', 'تهران', 12, 1200, 34, 185, 92, 'https://randomuser.me/api/portraits/men/32.jpg', '۱۲ سال محافظت نزدیک از مدیران؛ مسلط به پروتکل تخلیهٔ اضطراری.', '09124567890', 'arman_guard', 'نیروی ویژه', 'on'],
    ['مریم احمدی', ['بادیگارد'], 'تهران', 'تهران', 7, 950, 29, 170, 63, 'https://randomuser.me/api/portraits/women/44.jpg', 'محافظ بانوان با کمربند مشکی تکواندو و گواهی CPPO.', '09123214567', 'maryam.security', null, 'on'],
    ['کاوه شریفی', ['کارآگاه', 'وصول چک'], 'خراسان رضوی', 'مشهد', 15, 1500, 41, 178, 80, 'https://randomuser.me/api/portraits/men/45.jpg', 'کارآگاه پرونده‌های تجاری و وصول مطالبات با تیم میدانی.', '09158882233', 'kaveh.detective', null, 'busy'],
    ['سارا محمدی', ['محافظ خانواده'], 'اصفهان', 'اصفهان', 8, 900, 31, 168, 60, 'https://randomuser.me/api/portraits/women/65.jpg', 'متخصص حفاظت خانواده و همراهی بانوان و کودکان.', '09135556677', 'sara_protect', null, 'on'],
    ['بهرام عزیزی', ['اسکورت'], 'تهران', 'تهران', 10, 1100, 36, 182, 88, 'https://randomuser.me/api/portraits/men/22.jpg', 'سرپرست تیم‌های اسکورت نمایشگاهی و تشریفات رسمی.', '09127778899', 'bahram.escort', null, 'on'],
    ['حمید طاهری', ['راننده'], 'البرز', 'کرج', 9, 800, 38, 175, 82, 'https://randomuser.me/api/portraits/men/50.jpg', 'رانندهٔ محافظ با گواهینامهٔ رانندگی تدافعی پیشرفته.', '09192223344', 'hamid_driver', null, 'off'],
    ['نازنین کریمی', ['محافظ خانواده', 'بادیگارد'], 'فارس', 'شیراز', 6, 850, 27, 165, 58, 'https://randomuser.me/api/portraits/women/17.jpg', 'محافظ خانواده با مدرک پرستاری و گواهی حفاظت نزدیک.', '09174445566', 'nazanin.guard', null, 'on'],
    ['رضا قاسمی', ['کارآگاه', 'وصول چک'], 'آذربایجان شرقی', 'تبریز', 11, 1300, 39, 180, 85, 'https://randomuser.me/api/portraits/men/76.jpg', 'متخصص پرونده‌های تجاری و وصول چک.', '09146667788', 'reza.agency', null, 'busy'],
    ['امیر توکلی', ['اسکورت', 'راننده'], 'خراسان رضوی', 'مشهد', 8, 1000, 33, 183, 90, 'https://randomuser.me/api/portraits/men/15.jpg', 'اسکورت هیئت‌های تجاری و مهمانان خارجی.', '09151112233', 'amir.escort', null, 'on']
  ];
  const ins = db.prepare('INSERT INTO providers (ownerId,name,cats,prov,city,exp,price,age,height,weight,img,gallery,desc,phone,tg,badge,verified,st,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)');
  provs.forEach(p => ins.run(null, p[0], JSON.stringify(p[1]), p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9], JSON.stringify([p[9]]), p[10], p[11], p[12], p[13], p[14], new Date().toISOString()));
  const reqs = [
    [null, 'بادیگارد برای همایش ۳ روزه', 'بادیگارد شخصی', 'تهران', 5000, 1, 1, 0, '09120001122', 'teh_event', 'نیاز به دو بادیگارد حرفه‌ای برای همایش ۳ روزه با حضور مهمانان ویژه.', 'approved'],
    [null, 'محافظ خانواده برای سفر مشهد', 'محافظ خانواده', 'تهران', 3500, 0, 0, 0, '09123334455', '', 'محافظ خانواده برای سفر زیارتی یک‌هفتهٔ مشهد.', 'approved'],
    [null, 'کارآگاه برای پروندهٔ تجاری', 'کارآگاه خصوصی', 'اصفهان', 0, 0, 0, 1, '09136667788', 'esf_det', 'پیگیری پروندهٔ تجاری و جمع‌آوری مستندات.', 'approved'],
    [null, 'اسکورت نمایشگاه کتاب', 'اسکورت و تشریفات', 'تهران', 4200, 1, 0, 0, '09129990011', '', 'اسکورت مهمانان خارجی در نمایشگاه کتاب.', 'approved'],
    [null, 'رانندهٔ محافظ — یک ماه', 'رانندهٔ محافظ', 'کرج', 24000, 0, 0, 0, '09195556677', '', 'رانندهٔ محافظ تمام‌وقت برای یک ماه.', 'approved'],
    [null, 'وصول چک برگشتی — ۸۰۰ میلیون', 'وصول چک', 'شیراز', 0, 0, 0, 0, '09178889900', '', 'وصول چک برگشتی به مبلغ ۸۰۰ میلیون تومان.', 'approved']
  ];
  const insR = db.prepare('INSERT INTO requests (ownerId,title,cat,city,budget,urgent,special,bold,ladderUntil,phone,tg,desc,status,createdAt) VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?,?)');
  reqs.forEach(r => insR.run(r[0], r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], new Date().toISOString()));
  db.prepare('INSERT INTO users (name,phone,role,super,perms,pass,createdAt) VALUES (?,?,?,?,?,?,?)').run('مدیر سایت', process.env.ADMIN_PHONE || '09120000000', 'admin', 1, JSON.stringify(['all']), hashPass(process.env.ADMIN_PASS || 'admin123'), new Date().toISOString());
  log('دادهٔ اولیه ایجاد شد');
}

app.use(express.static(path.join(__dirname, 'public')));

/* ════ تنظیمات عمومی ════ */
app.get('/api/settings', (req, res) => res.json({ vipFee: settings.vipFee, badges: settings.badges, adPrices: settings.adPrices }));
app.get('/api/ticker', (req, res) => res.json(settings.ticker || []));

/* ════ احراز هویت ════ */
app.post('/api/auth/signup', (req, res) => {
  const { name, phone, password, role } = req.body || {};
  const ph = normDigits(phone || '');
  if (!name || !ph || !password) return res.status(400).json({ error: 'همهٔ فیلدها الزامی است' });
  if (!/^09\d{9}$/.test(ph)) return res.status(400).json({ error: 'شماره باید ۱۱ رقم و با 09 باشد' });
  if (password.length < 6) return res.status(400).json({ error: 'رمز حداقل ۶ کاراکتر' });
  if (db.prepare('SELECT id FROM users WHERE phone=?').get(ph)) return res.status(409).json({ error: 'این شماره قبلاً ثبت شده' });
  const info = db.prepare('INSERT INTO users (name,phone,role,super,perms,pass,createdAt) VALUES (?,?,?,0,?,?,?)').run(name, ph, role || 'کارفرما', JSON.stringify([]), hashPass(password), new Date().toISOString());
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO tokens (token,userId) VALUES (?,?)').run(token, info.lastInsertRowid);
  notifyAdmins('userSignup', `ثبت‌نام کاربر جدید: ${name} — ${ph} — نقش: ${role || 'کارفرما'}`);
  res.status(201).json({ token, name, role: role || 'کارفرما', phone: ph, super: false, perms: [] });
});
app.post('/api/auth/login', (req, res) => {
  const { phone, password } = req.body || {};
  const ph = normDigits(phone || '');
  const user = mapUser(db.prepare('SELECT * FROM users WHERE phone=?').get(ph));
  if (!user || !verifyPass(password || '', user.pass)) return res.status(401).json({ error: 'شماره یا رمز اشتباه است' });
  const token = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO tokens (token,userId) VALUES (?,?)').run(token, user.id);
  if (settings.notifSettings.userLogin) notifyAdmins('userLogin', `ورود کاربر: ${user.name} — ${user.phone}`);
  res.json({ token, name: user.name, role: user.role, phone: user.phone, super: !!user.super, perms: user.perms });
});
app.post('/api/auth/logout', (req, res) => { db.prepare('DELETE FROM tokens WHERE token=?').run(bearer(req)); res.json({ ok: true }); });
app.get('/api/auth/me', auth, (req, res) => res.json({ name: req.user.name, role: req.user.role, phone: req.user.phone, super: !!req.user.super, perms: req.user.perms }));

/* بازیابی رمز عبور */
app.post('/api/auth/forgot', async (req, res) => {
  const phone = normDigits((req.body || {}).phone || '');
  if (!/^09\d{9}$/.test(phone)) return res.status(400).json({ error: 'شماره باید ۱۱ رقم و با 09 باشد' });
  const user = db.prepare('SELECT * FROM users WHERE phone=?').get(phone);
  if (!user) return res.status(404).json({ error: 'کاربری با این شماره یافت نشد' });
  const code = String(Math.floor(10000 + Math.random() * 90000));
  db.prepare('INSERT INTO smsCodes (phone,code,exp) VALUES (?,?,?) ON CONFLICT(phone) DO UPDATE SET code=excluded.code, exp=excluded.exp').run(phone, code, Date.now() + 5 * 60000);
  await sendSms(phone, `شرخر — کد بازیابی رمز: ${code}`);
  res.json({ ok: true, devCode: process.env.NODE_ENV !== 'production' ? code : undefined });
});
app.post('/api/auth/forgot/verify', (req, res) => {
  const phone = normDigits((req.body || {}).phone || '');
  const code = normDigits((req.body || {}).code || '');
  const newPass = (req.body || {}).newPassword || '';
  if (!phone || !code || !newPass) return res.status(400).json({ error: 'همهٔ فیلدها الزامی است' });
  if (newPass.length < 6) return res.status(400).json({ error: 'رمز جدید حداقل ۶ کاراکتر' });
  const rec = db.prepare('SELECT code,exp FROM smsCodes WHERE phone=?').get(phone);
  if (!rec || rec.exp < Date.now()) return res.status(400).json({ error: 'کد منقضی شده؛ دوباره درخواست دهید' });
  if (rec.code !== code) return res.status(401).json({ error: 'کد اشتباه است' });
  db.prepare('DELETE FROM smsCodes WHERE phone=?').run(phone);
  db.prepare('UPDATE users SET pass=? WHERE phone=?').run(hashPass(newPass), phone);
  sendSms(phone, 'شرخر: رمز عبور شما با موفقیت تغییر کرد.');
  res.json({ ok: true });
});

/* تأیید شماره هنگام ثبت‌نام */
app.post('/api/auth/verify-phone', async (req, res) => {
  const phone = normDigits((req.body || {}).phone || '');
  if (!/^09\d{9}$/.test(phone)) return res.status(400).json({ error: 'شماره باید ۱۱ رقم و با 09 باشد' });
  if (db.prepare('SELECT id FROM users WHERE phone=?').get(phone)) return res.status(409).json({ error: 'این شماره قبلاً ثبت شده' });
  const code = String(Math.floor(10000 + Math.random() * 90000));
  db.prepare('INSERT INTO smsCodes (phone,code,exp) VALUES (?,?,?) ON CONFLICT(phone) DO UPDATE SET code=excluded.code, exp=excluded.exp').run(phone, code, Date.now() + 3 * 60000);
  await sendSms(phone, `شرخر — کد تأیید شماره: ${code}`);
  res.json({ ok: true, devCode: process.env.NODE_ENV !== 'production' ? code : undefined });
});

/* ════ نیروها ════ */
app.get('/api/providers', (req, res) => {
  const { cat, q, sort = 'newest', ageMin, heightMin, weightMin, expMin, photo, badge, ratingMin } = req.query;
  let list = db.prepare('SELECT * FROM providers WHERE verified=1').all().map(mapProvider);
  if (cat && cat !== 'همه') list = list.filter(p => p.cats.includes(cat));
  if (q) list = list.filter(p => (p.name + p.city + p.prov + p.cats.join(' ') + (p.desc || '')).includes(q));
  if (ageMin) list = list.filter(p => p.age >= +ageMin);
  if (heightMin) list = list.filter(p => p.height >= +heightMin);
  if (weightMin) list = list.filter(p => p.weight >= +weightMin);
  if (expMin) list = list.filter(p => p.exp >= +expMin);
  if (photo === '1') list = list.filter(p => p.img);
  if (badge) list = badge === 'any' ? list.filter(p => p.badge) : list.filter(p => p.badge === badge);
  list = list.map(providerWithRating);
  if (ratingMin) list = list.filter(p => p.rating >= +ratingMin);
  if (sort === 'oldest') list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  else if (sort === 'price_high') list.sort((a, b) => b.price - a.price);
  else if (sort === 'price_low') list.sort((a, b) => a.price - b.price);
  else if (sort === 'rating') list.sort((a, b) => b.rating - a.rating);
  else list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const limit = Math.min(+req.query.limit || 12, 60), page = Math.max(1, +req.query.page || 1);
  const total = list.length, pages = Math.max(1, Math.ceil(total / limit));
  res.json({ items: list.slice((page - 1) * limit, page * limit), total, page, pages });
});
app.get('/api/providers/:id/phone', (req, res) => { const p = db.prepare('SELECT phone FROM providers WHERE id=?').get(req.params.id); if (!p) return res.status(404).json({ error: 'یافت نشد' }); res.json({ phone: p.phone }); });

/* ════ نظرات ════ */
app.get('/api/providers/:id/reviews', (req, res) => res.json(db.prepare('SELECT id,providerId,providerName,reviewerName,rating,text,status,createdAt FROM reviews WHERE providerId=? AND status=? ORDER BY createdAt DESC').all(req.params.id, 'approved')));
app.post('/api/reviews', auth, (req, res) => {
  if (req.user.role !== 'کارفرما') return res.status(403).json({ error: 'فقط کارفرماها می‌توانند نظر ثبت کنند' });
  const { providerId, rating, text } = req.body || {};
  if (!providerId || !rating || rating < 1 || rating > 5) return res.status(400).json({ error: 'امتیاز باید بین ۱ تا ۵ باشد' });
  const p = db.prepare('SELECT id,name,phone FROM providers WHERE id=?').get(providerId);
  if (!p) return res.status(404).json({ error: 'نیرو یافت نشد' });
  db.prepare('INSERT INTO reviews (providerId,providerName,reviewerName,reviewerPhone,rating,text,status,createdAt) VALUES (?,?,?,?,?,?,?,?)').run(p.id, p.name, req.user.name, req.user.phone, rating, (text || '').slice(0, 500), 'pending', new Date().toISOString());
  notifyAdmins('review', `نظر جدید برای ${p.name} توسط ${req.user.name} — امتیاز ${rating} — در انتظار تأیید`);
  sendSms(p.phone, `شرخر: نظر جدیدی برای پروفایل شما ثبت شده است. پس از تأیید مدیر منتشر می‌شود.`);
  res.status(201).json({ ok: true, msg: 'نظر شما پس از تأیید مدیر منتشر می‌شود' });
});

/* ════ درخواست انجام کار ════ */
app.post('/api/jobrequests', auth, (req, res) => {
  if (req.user.role !== 'نیرو') return res.status(403).json({ error: 'فقط نیروها می‌توانند درخواست انجام کار بفرستند' });
  const { adId, message } = req.body || {};
  const ad = db.prepare('SELECT id,title,status FROM requests WHERE id=?').get(adId);
  if (!ad) return res.status(404).json({ error: 'آگهی یافت نشد' });
  if (ad.status !== 'approved') return res.status(400).json({ error: 'این آگهی در حال حاضر پذیرای درخواست نیست' });
  if (db.prepare('SELECT id FROM jobrequests WHERE adId=? AND providerPhone=?').get(adId, req.user.phone)) return res.status(409).json({ error: 'شما قبلاً برای این آگهی درخواست فرستاده‌اید' });
  const prov = db.prepare('SELECT id,name,tg FROM providers WHERE phone=?').get(req.user.phone);
  db.prepare('INSERT INTO jobrequests (adId,adTitle,providerId,providerName,providerPhone,providerTg,message,status,rating,createdAt) VALUES (?,?,?,?,?,?,?,?,NULL,?)').run(ad.id, ad.title, prov ? prov.id : null, req.user.name, req.user.phone, prov ? prov.tg : '', (message || '').slice(0, 500), 'pending', new Date().toISOString());
  notifyAdmins('jobRequested', `درخواست انجام کار جدید: ${req.user.name} برای آگهی «${ad.title}»`);
  res.status(201).json({ ok: true, msg: 'درخواست شما برای کارفرما ارسال شد' });
});
app.get('/api/jobrequests/ad/:adId', auth, (req, res) => {
  const ad = db.prepare('SELECT ownerId FROM requests WHERE id=?').get(req.params.adId);
  if (!ad) return res.status(404).json({ error: 'آگهی یافت نشد' });
  if (ad.ownerId !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'فقط صاحب آگهی می‌تواند درخواست‌ها را ببیند' });
  res.json(db.prepare('SELECT * FROM jobrequests WHERE adId=? ORDER BY createdAt DESC').all(req.params.adId));
});
app.get('/api/jobrequests/mine', auth, (req, res) => res.json(db.prepare('SELECT * FROM jobrequests WHERE providerPhone=? ORDER BY createdAt DESC').all(req.user.phone)));
app.patch('/api/jobrequests/:id/:action', auth, (req, res) => {
  const jr = db.prepare('SELECT * FROM jobrequests WHERE id=?').get(req.params.id);
  if (!jr) return res.status(404).json({ error: 'درخواست یافت نشد' });
  const ad = db.prepare('SELECT ownerId FROM requests WHERE id=?').get(jr.adId);
  if (!ad || (ad.ownerId !== req.user.id && req.user.role !== 'admin')) return res.status(403).json({ error: 'فقط صاحب آگهی این کار را می‌تواند انجام دهد' });
  const act = req.params.action;
  if (act === 'accept') {
    db.prepare("UPDATE jobrequests SET status='accepted' WHERE id=?").run(jr.id);
    db.prepare("UPDATE jobrequests SET status='rejected' WHERE adId=? AND id!=? AND status='pending'").run(jr.adId, jr.id);
    db.prepare("UPDATE requests SET status='inprogress' WHERE id=?").run(jr.adId);
    sendSms(jr.providerPhone, `شرخر: درخواست شما برای آگهی «${jr.adTitle}» پذیرفته شد.`);
    notifyAdmins('jobAccepted', `درخواست انجام کار پذیرفته شد: ${jr.providerName} برای «${jr.adTitle}»`);
    res.json({ ok: true, msg: 'درخواست پذیرفته شد و آگهی در حال انجام شد' });
  } else if (act === 'reject') {
    db.prepare("UPDATE jobrequests SET status='rejected' WHERE id=?").run(jr.id);
    res.json({ ok: true });
  } else if (act === 'rate') {
    const { rating } = req.body || {};
    if (!rating || rating < 1 || rating > 5) return res.status(400).json({ error: 'امتیاز باید بین ۱ تا ۵ باشد' });
    db.prepare('UPDATE jobrequests SET rating=? WHERE id=?').run(rating, jr.id);
    res.json({ ok: true, msg: 'امتیاز ثبت شد' });
  } else if (act === 'complete') {
    db.prepare("UPDATE jobrequests SET status='completed' WHERE id=?").run(jr.id);
    db.prepare("UPDATE requests SET status='completed' WHERE id=?").run(jr.adId);
    notifyAdmins('jobCompleted', `کار تکمیل شد: ${jr.providerName} برای «${jr.adTitle}»`);
    res.json({ ok: true, msg: 'پایان موفق کار ثبت شد' });
  } else res.status(400).json({ error: 'عملیات نامعتبر' });
});

/* ════ درخواست‌های کارفرما ════ */
app.get('/api/requests', (req, res) => {
  const { sort = 'newest', urgent } = req.query;
  let list = db.prepare('SELECT * FROM requests WHERE status IN (?,?)').all('approved', 'inprogress').map(mapRequest);
  if (urgent === '1') list = list.filter(r => r.urgent);
  const now = Date.now();
  list.forEach(r => { r.ladder = r.ladderUntil > now; });
  if (sort === 'oldest') list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  else if (sort === 'price_high') list.sort((a, b) => b.budget - a.budget);
  else list.sort((a, b) => (b.ladder - a.ladder) || (new Date(b.createdAt) - new Date(a.createdAt)));
  res.json(list);
});
app.get('/api/requests/mine', auth, (req, res) => res.json(db.prepare('SELECT * FROM requests WHERE ownerId=? ORDER BY createdAt DESC').all(req.user.id).map(mapRequest)));
app.post('/api/requests', auth, (req, res) => {
  const { title, cat, city, budget, urgent, tg, desc, phone } = req.body || {};
  const ph = normDigits(phone || req.user.phone);
  if (!title || !cat || !city) return res.status(400).json({ error: 'عنوان، دسته و شهر الزامی است' });
  if (!ph && !tg) return res.status(400).json({ error: 'شماره یا آیدی تلگرام الزامی است' });
  if (!desc || desc.trim().length < 10) return res.status(400).json({ error: 'توضیحات حداقل ۱۰ کاراکتر' });
  db.prepare('INSERT INTO requests (ownerId,title,cat,city,budget,urgent,special,bold,ladderUntil,phone,tg,desc,status,createdAt) VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?)').run(req.user.id, title, cat, city, +budget || 0, urgent ? 1 : 0, 0, 0, ph, tg || '', desc.trim(), 'pending', new Date().toISOString());
  notifyAdmins('request', `درخواست جدید کارفرما: ${title} — ${cat} — ${city} — در انتظار تأیید`);
  res.status(201).json({ ok: true, msg: 'آگهی پس از تأیید مدیر منتشر می‌شود' });
});
app.delete('/api/requests/:id', auth, (req, res) => {
  const r = db.prepare('SELECT ownerId FROM requests WHERE id=?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'یافت نشد' });
  if (r.ownerId !== req.user.id && req.user.role !== 'admin') return res.status(403).json({ error: 'دسترسی ندارید' });
  db.prepare('DELETE FROM requests WHERE id=?').run(req.params.id);
  db.prepare('DELETE FROM jobrequests WHERE adId=?').run(req.params.id);
  res.json({ ok: true });
});
app.post('/api/requests/:id/boost', auth, async (req, res) => {
  const { boost } = req.body || {};
  const r = db.prepare('SELECT ownerId,title FROM requests WHERE id=?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'یافت نشد' });
  if (r.ownerId !== req.user.id) return res.status(403).json({ error: 'دسترسی ندارید' });
  const labels = { bold: 'بولد', special: 'برچسب ویژه', urgent: 'برچسب فوری', ladder: 'نردبان ۷ روزه' };
  if (!labels[boost]) return res.status(400).json({ error: 'نوع ارتقا نامعتبر' });
  const amount = settings.adPrices[boost] || 0;
  const pay = await requestPaymentGateway(amount, `ارتقای آگهی (${labels[boost]})`, 'BOOST-' + Date.now());
  if (!pay.ok) return res.status(502).json({ error: pay.error });
  db.prepare('INSERT INTO payments (trackId,amount,description,status,phone,meta,createdAt) VALUES (?,?,?,?,?,?,?)').run(pay.trackId, amount, `ارتقا: ${labels[boost]} — ${r.title}`, 'pending', req.user.phone, JSON.stringify({ type: 'boost', adId: r.id, boost }), new Date().toISOString());
  res.status(201).json({ paymentUrl: pay.paymentUrl, trackId: pay.trackId });
});

/* ════ پرداخت ════ */
app.get('/pay/start/:trackId', (req, res) => {
  const pay = db.prepare('SELECT * FROM payments WHERE trackId=?').get(req.params.trackId);
  if (!pay) return res.send('تراکنش یافت نشد');
  res.send(`<!DOCTYPE html><html lang="fa" dir="rtl"><head><meta charset="UTF-8"><title>درگاه پرداخت</title><style>body{font-family:Tahoma;background:#111;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;flex-direction:column;gap:20px}.box{background:#222;padding:40px;border-radius:12px;text-align:center}button{background:#fff;color:#111;border:none;padding:12px 30px;border-radius:8px;font-size:16px;cursor:pointer;font-weight:bold;margin:8px}</style></head><body><div class="box"><h2>درگاه پرداخت شرخر</h2><p>مبلغ: ${Number(pay.amount).toLocaleString('fa-IR')} تومان</p><p>${pay.description}</p><button onclick="location.href='/pay/callback?trackId=${pay.trackId}&success=1'">پرداخت موفق</button><button onclick="location.href='/pay/callback?trackId=${pay.trackId}&success=0'">انصراف</button></div></body></html>`);
});
app.get('/pay/callback', async (req, res) => {
  const { trackId, success } = req.query;
  const pay = db.prepare('SELECT * FROM payments WHERE trackId=?').get(trackId);
  if (!pay) return res.redirect('/?pay=notfound');
  if (success !== '1') { db.prepare("UPDATE payments SET status='failed' WHERE id=?").run(pay.id); return res.redirect('/?pay=failed'); }
  const v = await verifyPaymentGateway(trackId, pay.amount);
  if (!v.ok) { db.prepare("UPDATE payments SET status='failed' WHERE id=?").run(pay.id); return res.redirect('/?pay=failed'); }
  db.prepare("UPDATE payments SET status='paid', refId=? WHERE id=?").run(v.refId, pay.id);
  const meta = jparse(pay.meta, {});
  if (meta.type === 'vip') notifyAdmins('vip', `درخواست VIP پرداخت‌شده — ${pay.phone} — ${pay.amount} تومان`);
  else if (meta.type === 'badge') { db.prepare('INSERT INTO badgereqs (providerId,providerName,badge,amount,status,createdAt) VALUES (?,?,?,?,?,?)').run(meta.providerId, meta.providerName, meta.badge, pay.amount, 'pending', new Date().toISOString()); notifyAdmins('badge', `درخواست درجه «${meta.badge}» — ${meta.providerName} — پرداخت‌شده`); }
  else if (meta.type === 'boost') { const ad = db.prepare('SELECT id FROM requests WHERE id=?').get(meta.adId); if (ad) { if (meta.boost === 'ladder') db.prepare('UPDATE requests SET ladderUntil=? WHERE id=?').run(Date.now() + 7 * 24 * 3600 * 1000, ad.id); else db.prepare(`UPDATE requests SET ${meta.boost}=1 WHERE id=?`).run(ad.id); } }
  res.redirect('/?pay=success&ctx=' + (meta.type || 'pay') + '&ref=' + encodeURIComponent(v.refId));
});
app.post('/api/vip', auth, async (req, res) => {
  const { svc, prov, desc } = req.body || {};
  if (!svc || !prov || !desc || desc.trim().length < 20) return res.status(400).json({ error: 'همهٔ فیلدها و توضیحات حداقل ۲۰ کاراکتر الزامی است' });
  const pay = await requestPaymentGateway(settings.vipFee, 'خدمات ویژه VIP', 'VIP-' + Date.now());
  if (!pay.ok) return res.status(502).json({ error: pay.error });
  db.prepare('INSERT INTO payments (trackId,amount,description,status,phone,meta,createdAt) VALUES (?,?,?,?,?,?,?)').run(pay.trackId, settings.vipFee, 'خدمات ویژه VIP', 'pending', req.user.phone, JSON.stringify({ type: 'vip', svc, prov, desc, name: req.user.name }), new Date().toISOString());
  res.status(201).json({ paymentUrl: pay.paymentUrl, trackId: pay.trackId });
});

/* ════ درجات همکاری ════ */
app.get('/api/badges', (req, res) => res.json(Object.entries(settings.badges).map(([name, price]) => ({ name, price }))));
app.get('/api/me/provider', auth, (req, res) => { const p = db.prepare('SELECT * FROM providers WHERE phone=?').get(req.user.phone); if (!p) return res.status(404).json({ error: 'پروفایل نیرو ندارید' }); res.json(providerWithRating(mapProvider(p))); });
app.get('/api/badges/mine', auth, (req, res) => { const p = db.prepare('SELECT id FROM providers WHERE phone=?').get(req.user.phone); res.json(p ? db.prepare('SELECT * FROM badgereqs WHERE providerId=? ORDER BY createdAt DESC').all(p.id) : []); });
app.post('/api/badges/buy', auth, async (req, res) => {
  const { badge } = req.body || {};
  const p = db.prepare('SELECT id,name,badge FROM providers WHERE phone=?').get(req.user.phone);
  if (!p) return res.status(404).json({ error: 'پروفایل نیرو ندارید' });
  if (!settings.badges[badge]) return res.status(400).json({ error: 'درجه نامعتبر' });
  if (p.badge === badge) return res.status(409).json({ error: 'این درجه را دارید' });
  const pay = await requestPaymentGateway(settings.badges[badge], `خرید درجه ${badge}`, 'BDG-' + Date.now());
  if (!pay.ok) return res.status(502).json({ error: pay.error });
  db.prepare('INSERT INTO payments (trackId,amount,description,status,phone,meta,createdAt) VALUES (?,?,?,?,?,?,?)').run(pay.trackId, settings.badges[badge], `خرید درجه ${badge}`, 'pending', req.user.phone, JSON.stringify({ type: 'badge', providerId: p.id, providerName: p.name, badge }), new Date().toISOString());
  res.status(201).json({ paymentUrl: pay.paymentUrl, trackId: pay.trackId });
});

/* ════ ویرایش پروفایل نیرو ════ */
app.get('/api/me/profilereqs', auth, (req, res) => { const p = db.prepare('SELECT id FROM providers WHERE phone=?').get(req.user.phone); res.json(p ? db.prepare('SELECT * FROM profileReqs WHERE providerId=? ORDER BY createdAt DESC').all(p.id) : []); });
app.post('/api/me/provider/request', auth, (req, res) => {
  const p = db.prepare('SELECT id,name FROM providers WHERE phone=?').get(req.user.phone);
  if (!p) return res.status(404).json({ error: 'پروفایل نیرو ندارید' });
  const { type, payload } = req.body || {};
  if (!['info', 'tg', 'password'].includes(type)) return res.status(400).json({ error: 'نوع نامعتبر' });
  db.prepare('INSERT INTO profileReqs (providerId,providerName,type,payload,status,createdAt) VALUES (?,?,?,?,?,?)').run(p.id, p.name, type, JSON.stringify(payload || {}), 'pending', new Date().toISOString());
  notifyAdmins('edit', `درخواست ویرایش پروفایل توسط ${p.name} — در انتظار تأیید`);
  res.status(201).json({ ok: true });
});
app.delete('/api/me/provider', auth, (req, res) => {
  const p = db.prepare('SELECT id FROM providers WHERE phone=?').get(req.user.phone);
  if (!p) return res.status(404).json({ error: 'پروفایل نیرو ندارید' });
  db.prepare('DELETE FROM providers WHERE id=?').run(p.id);
  db.prepare('DELETE FROM profileReqs WHERE providerId=?').run(p.id);
  db.prepare('DELETE FROM badgereqs WHERE providerId=?').run(p.id);
  res.json({ ok: true });
});

/* ════ پشتیبانی ════ */
app.post('/api/support', (req, res) => {
  const { name, phone, text } = req.body || {};
  if (!name || !text) return res.status(400).json({ error: 'نام و پیام الزامی است' });
  db.prepare('INSERT INTO support (name,phone,text,status,createdAt) VALUES (?,?,?,?,?)').run(name, normDigits(phone || ''), text.slice(0, 500), 'new', new Date().toISOString());
  notifyAdmins('support', `پیام پشتیبانی از ${name}: ${text.slice(0, 100)}`);
  res.status(201).json({ ok: true });
});

/* ════ پنل مدیریت ════ */
app.get('/api/admin/stats', admin, (req, res) => res.json({
  providers: db.prepare('SELECT COUNT(*) c FROM providers WHERE verified=1').get().c,
  pending: db.prepare('SELECT COUNT(*) c FROM providers WHERE verified=0').get().c,
  pendingReviews: db.prepare("SELECT COUNT(*) c FROM reviews WHERE status='pending'").get().c,
  pendingJobs: db.prepare("SELECT COUNT(*) c FROM jobrequests WHERE status='pending'").get().c,
  pendingReqs: db.prepare("SELECT COUNT(*) c FROM requests WHERE status='pending'").get().c,
  support: db.prepare("SELECT COUNT(*) c FROM support WHERE status='new'").get().c,
  users: db.prepare('SELECT COUNT(*) c FROM users').get().c,
  revenue: db.prepare("SELECT COALESCE(SUM(amount),0) s FROM payments WHERE status='paid'").get().s
}));

/* نیروها با صفحه‌بندی + فیلتر */
app.get('/api/admin/providers', perm('providers'), (req, res) => {
  const { page = 1, limit = 10, sort = 'newest', q, badge, verified } = req.query;
  let list = db.prepare('SELECT * FROM providers').all().map(mapProvider);
  if (q) list = list.filter(p => (p.name + p.city + p.prov).includes(q));
  if (badge) list = badge === 'any' ? list.filter(p => p.badge) : list.filter(p => p.badge === badge);
  if (verified === '1') list = list.filter(p => p.verified);
  if (verified === '0') list = list.filter(p => !p.verified);
  if (sort === 'oldest') list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  else if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'fa'));
  else list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const lim = Math.min(+limit, 100), pg = Math.max(1, +page);
  const total = list.length, pages = Math.max(1, Math.ceil(total / lim));
  res.json({ items: list.slice((pg - 1) * lim, pg * lim), total, page: pg, pages });
});
app.get('/api/admin/providers/:id', perm('providers'), (req, res) => {
  const p = db.prepare('SELECT * FROM providers WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'یافت نشد' });
  res.json(providerWithRating(mapProvider(p)));
});
app.put('/api/admin/providers/:id', perm('providers'), (req, res) => {
  const p = db.prepare('SELECT * FROM providers WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'یافت نشد' });
  const b = req.body || {};
  db.prepare('UPDATE providers SET name=?,cats=?,prov=?,city=?,exp=?,price=?,age=?,height=?,weight=?,desc=?,phone=?,tg=?,badge=?,verified=?,st=? WHERE id=?').run(
    b.name ?? p.name, JSON.stringify(b.cats || jparse(p.cats, [])), b.prov ?? p.prov, b.city ?? p.city,
    b.exp ?? p.exp, b.price ?? p.price, b.age ?? p.age, b.height ?? p.height, b.weight ?? p.weight,
    (b.desc ?? p.desc).slice(0, 300), normDigits(b.phone ?? p.phone), b.tg ?? p.tg, b.badge ?? p.badge,
    b.verified !== undefined ? (b.verified ? 1 : 0) : p.verified, b.st ?? p.st, req.params.id);
  res.json({ ok: true });
});
app.post('/api/admin/providers', perm('providers'), (req, res) => {
  const b = req.body || {};
  if (!b.name) return res.status(400).json({ error: 'نام الزامی است' });
  let img = '';
  try { if (b.photoBase64) img = saveMedia(b.photoBase64); } catch {}
  const info = db.prepare('INSERT INTO providers (ownerId,name,cats,prov,city,exp,price,age,height,weight,img,gallery,desc,phone,tg,badge,verified,st,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)').run(
    null, b.name, JSON.stringify(b.cats || []), b.prov || '', b.city || '', +b.exp || 0, +b.price || 0, +b.age || 0, +b.height || 0, +b.weight || 0, img, JSON.stringify(img ? [img] : []), (b.desc || '').slice(0, 300), normDigits(b.phone || ''), (b.tg || '').replace(/^@/, ''), b.badge || null, b.st || 'on', new Date().toISOString());
  res.status(201).json({ ok: true, id: info.lastInsertRowid });
});
app.patch('/api/admin/providers/:id', perm('providers'), (req, res) => {
  const p = db.prepare('SELECT * FROM providers WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'یافت نشد' });
  if (typeof req.body.verified === 'boolean') {
    db.prepare('UPDATE providers SET verified=? WHERE id=?').run(req.body.verified ? 1 : 0, p.id);
    if (req.body.verified) { sendSms(p.phone, `شرخر: حساب شما تأیید شد و پروفایل‌تان منتشر شد.`); notifyAdmins('forceApproved', `نیرو تأیید شد: ${p.name}`); }
    else notifyAdmins('forceRejected', `نیرو رد شد: ${p.name}`);
  }
  res.json({ ok: true });
});
app.delete('/api/admin/providers/:id', perm('providers'), (req, res) => { db.prepare('DELETE FROM providers WHERE id=?').run(req.params.id); res.json({ ok: true }); });
app.post('/api/admin/providers/:id/photos', perm('providers'), (req, res) => {
  const p = db.prepare('SELECT gallery FROM providers WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'یافت نشد' });
  let url; try { url = saveMedia(req.body.data); } catch (e) { return res.status(400).json({ error: e.message }); }
  const gal = jparse(p.gallery, []); gal.push(url);
  db.prepare('UPDATE providers SET gallery=? WHERE id=?').run(JSON.stringify(gal), req.params.id);
  res.status(201).json({ url });
});
app.delete('/api/admin/providers/:id/photos', perm('providers'), (req, res) => {
  const p = db.prepare('SELECT gallery FROM providers WHERE id=?').get(req.params.id);
  if (!p) return res.status(404).json({ error: 'یافت نشد' });
  const gal = jparse(p.gallery, []).filter(u => u !== req.body.url);
  db.prepare('UPDATE providers SET gallery=? WHERE id=?').run(JSON.stringify(gal), req.params.id);
  res.json({ ok: true });
});
app.get('/api/admin/profilereqs', perm('providers'), (req, res) => res.json(db.prepare('SELECT * FROM profileReqs ORDER BY createdAt DESC').all()));
app.patch('/api/admin/profilereqs/:id', perm('providers'), (req, res) => {
  const r = db.prepare('SELECT * FROM profileReqs WHERE id=?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'یافت نشد' });
  if (req.body.approve) { db.prepare("UPDATE profileReqs SET status='done' WHERE id=?").run(r.id); }
  else db.prepare("UPDATE profileReqs SET status='rejected' WHERE id=?").run(r.id);
  res.json({ ok: true });
});
app.delete('/api/admin/profilereqs/:id', perm('providers'), (req, res) => { db.prepare('DELETE FROM profileReqs WHERE id=?').run(req.params.id); res.json({ ok: true }); });
app.get('/api/admin/badgereqs', perm('providers'), (req, res) => res.json(db.prepare('SELECT * FROM badgereqs ORDER BY createdAt DESC').all()));
app.patch('/api/admin/badgereqs/:id', perm('providers'), (req, res) => {
  const r = db.prepare('SELECT * FROM badgereqs WHERE id=?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'یافت نشد' });
  if (req.body.approve) { db.prepare('UPDATE providers SET badge=? WHERE id=?').run(r.badge, r.providerId); db.prepare("UPDATE badgereqs SET status='done' WHERE id=?").run(r.id); sendSms(db.prepare('SELECT phone FROM providers WHERE id=?').get(r.providerId)?.phone, `شرخر: درجه «${r.badge}» برای شما فعال شد.`); }
  else db.prepare("UPDATE badgereqs SET status='rejected' WHERE id=?").run(r.id);
  res.json({ ok: true });
});
app.delete('/api/admin/badgereqs/:id', perm('providers'), (req, res) => { db.prepare('DELETE FROM badgereqs WHERE id=?').run(req.params.id); res.json({ ok: true }); });
app.get('/api/admin/reviews', perm('providers'), (req, res) => res.json(db.prepare('SELECT * FROM reviews ORDER BY createdAt DESC').all()));
app.patch('/api/admin/reviews/:id', perm('providers'), (req, res) => {
  const r = db.prepare('SELECT * FROM reviews WHERE id=?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'یافت نشد' });
  db.prepare('UPDATE reviews SET status=? WHERE id=?').run(req.body.approve ? 'approved' : 'rejected', r.id);
  res.json({ ok: true });
});
app.delete('/api/admin/reviews/:id', perm('providers'), (req, res) => { db.prepare('DELETE FROM reviews WHERE id=?').run(req.params.id); res.json({ ok: true }); });
app.get('/api/admin/requests', perm('requests'), (req, res) => res.json(db.prepare('SELECT * FROM requests ORDER BY createdAt DESC').all().map(mapRequest)));
app.post('/api/admin/requests', perm('requests'), (req, res) => {
  const b = req.body || {};
  if (!b.title) return res.status(400).json({ error: 'عنوان الزامی است' });
  db.prepare('INSERT INTO requests (ownerId,title,cat,city,budget,urgent,special,bold,ladderUntil,phone,tg,desc,status,createdAt) VALUES (?,?,?,?,?,?,?,?,0,?,?,?,?)').run(
    null, b.title, b.cat || '', b.city || '', +b.budget || 0, b.urgent ? 1 : 0, b.special ? 1 : 0, b.bold ? 1 : 0, normDigits(b.phone || ''), (b.tg || '').replace(/^@/, ''), (b.desc || '').slice(0, 500), 'approved', new Date().toISOString());
  res.status(201).json({ ok: true });
});
app.patch('/api/admin/requests/:id', perm('requests'), (req, res) => {
  const r = db.prepare('SELECT * FROM requests WHERE id=?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'یافت نشد' });
  if (req.body.status) { db.prepare('UPDATE requests SET status=? WHERE id=?').run(req.body.status, r.id); if (req.body.status === 'approved' && r.phone) sendSms(r.phone, `شرخر: آگهی شما «${r.title}» تأیید و منتشر شد.`); }
  res.json({ ok: true });
});
app.delete('/api/admin/requests/:id', perm('requests'), (req, res) => { db.prepare('DELETE FROM requests WHERE id=?').run(req.params.id); db.prepare('DELETE FROM jobrequests WHERE adId=?').run(req.params.id); res.json({ ok: true }); });
app.get('/api/admin/jobrequests', perm('requests'), (req, res) => res.json(db.prepare('SELECT * FROM jobrequests ORDER BY createdAt DESC').all()));
app.delete('/api/admin/jobrequests/:id', perm('requests'), (req, res) => { db.prepare('DELETE FROM jobrequests WHERE id=?').run(req.params.id); res.json({ ok: true }); });
app.get('/api/admin/support', perm('support'), (req, res) => res.json(db.prepare('SELECT * FROM support ORDER BY createdAt DESC').all()));
app.patch('/api/admin/support/:id', perm('support'), (req, res) => { db.prepare("UPDATE support SET status='done' WHERE id=?").run(req.params.id); res.json({ ok: true }); });
app.delete('/api/admin/support/:id', perm('support'), (req, res) => { db.prepare('DELETE FROM support WHERE id=?').run(req.params.id); res.json({ ok: true }); });

/* کاربران با صفحه‌بندی + فیلتر */
app.get('/api/admin/users', perm('users'), (req, res) => {
  const { page = 1, limit = 10, sort = 'newest', q, role, badge } = req.query;
  let list = db.prepare('SELECT id,name,phone,role,super,perms,createdAt FROM users').all().map(u => ({ ...u, super: !!u.super, perms: jparse(u.perms, []) }));
  if (q) list = list.filter(u => (u.name + u.phone).includes(q));
  if (role) list = list.filter(u => u.role === role);
  if (badge === 'graded') list = list.filter(u => { const p = db.prepare('SELECT badge FROM providers WHERE phone=?').get(u.phone); return p && p.badge; });
  if (sort === 'oldest') list.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  else if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'fa'));
  else list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const lim = Math.min(+limit, 100), pg = Math.max(1, +page);
  const total = list.length, pages = Math.max(1, Math.ceil(total / lim));
  res.json({ items: list.slice((pg - 1) * lim, pg * lim), total, page: pg, pages });
});
app.get('/api/admin/users/:id', perm('users'), (req, res) => {
  const u = db.prepare('SELECT id,name,phone,role,super,perms,createdAt FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'یافت نشد' });
  const prov = db.prepare('SELECT * FROM providers WHERE phone=?').get(u.phone);
  res.json({ ...u, super: !!u.super, perms: jparse(u.perms, []), provider: prov ? mapProvider(prov) : null });
});
app.put('/api/admin/users/:id', perm('users'), (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'یافت نشد' });
  const b = req.body || {};
  db.prepare('UPDATE users SET name=?,phone=?,role=? WHERE id=?').run(b.name ?? u.name, normDigits(b.phone ?? u.phone), b.role ?? u.role, req.params.id);
  res.json({ ok: true });
});
app.delete('/api/admin/users/:id', perm('users'), (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'یافت نشد' });
  if (u.super) return res.status(403).json({ error: 'مدیر ارشد قابل حذف نیست' });
  db.prepare('DELETE FROM users WHERE id=?').run(req.params.id);
  db.prepare('DELETE FROM tokens WHERE userId=?').run(req.params.id);
  res.json({ ok: true });
});
/* تغییر رمز توسط مدیر */
app.post('/api/admin/users/:id/resetpass', perm('users'), (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'یافت نشد' });
  const { newPassword } = req.body || {};
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: 'رمز جدید حداقل ۶ کاراکتر' });
  db.prepare('UPDATE users SET pass=? WHERE id=?').run(hashPass(newPassword), u.id);
  sendSms(u.phone, `شرخر: رمز عبور حساب شما توسط مدیریت تغییر کرد.`);
  res.json({ ok: true });
});
/* ارسال پیام به کاربر توسط مدیر */
app.post('/api/admin/users/:id/message', perm('users'), async (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'کاربر یافت نشد' });
  const text = (req.body || {}).text || '';
  if (!text) return res.status(400).json({ error: 'متن پیام الزامی است' });
  await sendSms(u.phone, `شرخر: ${text}`);
  logSms(u.phone, text, 'مدیر به کاربر');
  res.json({ ok: true });
});
app.get('/api/admin/admins', superOnly, (req, res) => res.json(db.prepare("SELECT id,name,phone,role,super,perms FROM users WHERE role='admin'").all().map(u => ({ ...u, super: !!u.super, perms: jparse(u.perms, []) }))));
app.post('/api/admin/admins', superOnly, (req, res) => {
  const { name, phone, password, perms } = req.body || {};
  const ph = normDigits(phone || '');
  if (!name || !ph || !password) return res.status(400).json({ error: 'همهٔ فیلدها الزامی است' });
  if (!/^09\d{9}$/.test(ph)) return res.status(400).json({ error: 'شماره نامعتبر' });
  if (password.length < 6) return res.status(400).json({ error: 'رمز حداقل ۶ کاراکتر' });
  if (db.prepare('SELECT id FROM users WHERE phone=?').get(ph)) return res.status(409).json({ error: 'این شماره قبلاً ثبت شده' });
  if (!Array.isArray(perms) || !perms.length) return res.status(400).json({ error: 'حداقل یک دسترسی انتخاب کنید' });
  db.prepare("INSERT INTO users (name,phone,role,super,perms,pass,createdAt) VALUES (?,?,?,0,?,?,?)").run(name, ph, 'admin', JSON.stringify(perms), hashPass(password), new Date().toISOString());
  res.status(201).json({ ok: true });
});
app.delete('/api/admin/admins/:id', superOnly, (req, res) => {
  const u = db.prepare('SELECT * FROM users WHERE id=?').get(req.params.id);
  if (!u) return res.status(404).json({ error: 'یافت نشد' });
  if (u.super) return res.status(403).json({ error: 'مدیر ارشد قابل حذف نیست' });
  if (u.id === req.user.id) return res.status(403).json({ error: 'خودتان را نمی‌توانید حذف کنید' });
  db.prepare('DELETE FROM users WHERE id=?').run(req.params.id);
  db.prepare('DELETE FROM tokens WHERE userId=?').run(req.params.id);
  res.json({ ok: true });
});
app.get('/api/admin/sms/config', perm('sms'), (req, res) => res.json({ adminPhones: settings.adminPhones || [], notifSettings: settings.notifSettings || {}, ready: smsReady() }));
app.post('/api/admin/sms/config', perm('sms'), (req, res) => {
  const { adminPhones, notifSettings } = req.body || {};
  if (Array.isArray(adminPhones)) settings.adminPhones = adminPhones.map(normDigits).filter(p => /^09\d{9}$/.test(p));
  if (notifSettings) settings.notifSettings = notifSettings;
  persistSettings(); res.json({ ok: true });
});
app.get('/api/admin/sms/log', perm('sms'), (req, res) => res.json(db.prepare('SELECT * FROM smslog ORDER BY id DESC LIMIT 60').all()));
app.post('/api/admin/sms/send', perm('sms'), async (req, res) => {
  const { mode, to, text } = req.body || {};
  if (!text) return res.status(400).json({ error: 'متن الزامی است' });
  let targets = [];
  if (mode === 'all-providers') targets = db.prepare('SELECT phone FROM providers').all().map(r => r.phone);
  else if (mode === 'all-employers') targets = db.prepare("SELECT phone FROM users WHERE role='کارفرما'").all().map(r => r.phone);
  else targets = [normDigits(to || '')];
  targets = [...new Set(targets.filter(p => /^09\d{9}$/.test(p)))];
  if (!targets.length) return res.status(400).json({ error: 'گیرندهٔ معتبری یافت نشد' });
  for (const t of targets) { await sendSms(t, text); logSms(t, text, mode === 'single' ? 'تکی' : 'همگانی'); }
  res.json({ ok: true, count: targets.length });
});
app.post('/api/admin/ticker', perm('sms'), (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items) || !items.length) return res.status(400).json({ error: 'حداقل یک اعلان' });
  settings.ticker = items.map(i => String(i).trim()).filter(Boolean).slice(0, 12);
  persistSettings(); res.json({ ok: true });
});
app.get('/api/admin/settings', perm('finance'), (req, res) => res.json(settings));
app.post('/api/admin/settings', perm('finance'), (req, res) => {
  const b = req.body || {};
  if (b.vipFee != null) settings.vipFee = +b.vipFee;
  if (b.badges) settings.badges = { ...settings.badges, ...b.badges };
  if (b.adPrices) settings.adPrices = { ...settings.adPrices, ...b.adPrices };
  persistSettings(); res.json({ ok: true });
});
app.get('/api/admin/payments', perm('finance'), (req, res) => res.json(db.prepare('SELECT * FROM payments ORDER BY id DESC').all()));

app.get('/debug', (req, res) => res.json({ ok: true }));

initSchema(); loadSettings();
if (!db.prepare('SELECT id FROM users WHERE super=1').get()) seedData();
persistSettings();
app.listen(PORT, () => log(`شرخر در حال اجرا: http://localhost:${PORT}`));