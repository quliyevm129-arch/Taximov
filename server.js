const express = require('express');
const cors = require('cors');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Lokal .env faylı (Render-də Environment bölməsi istifadə olunur)
try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}

const app = express();
const PORT = process.env.PORT || 3000;
const USERS_FILE = path.join(__dirname, 'users.json');
const BACKUP_KEY_NAME = 'taximov:backup';
const HTTP = { timeout: 8000, headers: { 'User-Agent': 'TaksiApp/1.0' } };
const EMPTY = 'Zəhmət olmasa nömrə və şifrəni daxil edin.';

app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.set('trust proxy', 1); // Render proxy arxasında real IP
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
  next();
});

function limit(max, minutes) {
  const hits = new Map();
  setInterval(() => hits.clear(), minutes * 60000).unref();
  return (req, res, next) => {
    const count = (hits.get(req.ip) || 0) + 1;
    hits.set(req.ip, count);
    if (count > max) return res.status(429).json({ error: 'Çox sayda cəhd. Bir az sonra yenidən yoxlayın.' });
    next();
  };
}
app.use(['/api/signup', '/api/login', '/api/account'], limit(20, 15));
app.use('/api/admin', limit(200, 15));
app.use(['/api/search', '/api/compare', '/api/click', '/api/feedback'], limit(60, 1));
app.use(['/api/paid', '/api/cron'], limit(20, 1));

const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const sign = data => crypto.createHmac('sha256', SECRET).update(data).digest('base64url');
function createToken(phone, role) {
  const data = Buffer.from(JSON.stringify({ phone, role, iat: Date.now(), exp: Date.now() + 30 * 864e5 })).toString('base64url');
  return `${data}.${sign(data)}`;
}
function requireLogin(req, res, next) {
  const [data, mac] = String(req.get('authorization') || '').replace('Bearer ', '').split('.');
  if (data && mac === sign(data)) {
    req.user = JSON.parse(Buffer.from(data, 'base64url'));
    if (req.user.exp > Date.now()) return next();
  }
  res.status(401).json({ error: 'Sessiya bitib. Yenidən daxil olun.' });
}
const adminPhone = () => String(process.env.ADMIN_PHONE || '').replace(/[\s()-]/g, '');
function requireAdmin(req, res, next) {
  if (req.user.role === 'admin' && req.user.phone === adminPhone()) return next();
  res.status(403).json({ error: 'İcazəsiz giriş' });
}

const scrypt = (password, salt) => crypto.scryptSync(password, salt, 32).toString('hex');
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `s1:${salt}:${scrypt(password, salt)}`;
}
function checkPassword(password, stored) {
  if (!stored.startsWith('s1:')) return password === stored; // köhnə qeydlər
  const [, salt, hash] = stored.split(':');
  return scrypt(password, salt) === hash;
}
const cleanPhone = value => String(value || '').replace(/[\s()-]/g, '');

// Silinmiş və ya bloklanmış istifadəçi qiymət ala bilməz
async function activeUser(req, res, next) {
  if (req.user.role === 'admin') return next();
  const user = (await loadUsers()).find(u => u.phone === req.user.phone);
  // şifrə dəyişibsə köhnə sessiya bağlanır
  if (user && !user.blocked && !(user.passwordChanged > (req.user.iat || 0))) return next();
  res.status(401).json({ error: 'Hesab aktiv deyil.' });
}

/* ---------- Saxlama ---------- */
function readLocal() {
  try {
    if (!fs.existsSync(USERS_FILE)) return [];
    const users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8').trim() || '[]');
    if (!Array.isArray(users)) throw new Error('users.json massiv deyil');
    return users;
  } catch (err) {
    console.error('users.json oxunmadı:', err.message);
    try { fs.copyFileSync(USERS_FILE, USERS_FILE + '.bak'); } catch (e) { console.error(e.message); }
    return [];
  }
}

// Upstash Redis REST: BACKUP_URL = REST URL, BACKUP_KEY = REST token
async function backup(command) {
  const res = await fetch(process.env.BACKUP_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.BACKUP_KEY}` },
    body: JSON.stringify(command),
    signal: AbortSignal.timeout(8000)
  });
  if (!res.ok) {
    alertError('Ehtiyat baza (Upstash)');
    throw new Error(`backup ${res.status}`);
  }
  return (await res.json()).result;
}
const hasBackup = () => Boolean(process.env.BACKUP_URL && process.env.BACKUP_KEY);
const merge = (first, second) => [...new Map([...first, ...second].map(u => [u.phone, u])).values()];
const readBackup = async () => JSON.parse((await backup(['GET', BACKUP_KEY_NAME])) || '[]');

async function loadUsers() {
  const local = readLocal();
  if (!hasBackup()) return local;
  try {
    return merge(local, await readBackup());
  } catch (err) {
    console.warn('Backup oxunmadı:', err.message);
    return local;
  }
}

async function saveUsers(users) {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
  } catch (err) {
    console.error('users.json yazılmadı:', err.message);
    return false;
  }
  if (hasBackup()) {
    try {
      // Uzaq nüsxə oxunmasa, üstünə yazılmır
      const all = merge(await readBackup(), users);
      await backup(['SET', BACKUP_KEY_NAME, JSON.stringify(all)]);
    } catch (err) {
      console.warn('Backup yazılmadı:', err.message);
    }
  }
  return true;
}

// Eyni anda gələn qeydiyyatlar növbə ilə işlənir
let queue = Promise.resolve();
function inQueue(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

/* ---------- Route-lar ---------- */
app.get('/api/health', (req, res) => {
  res.json({ ok: true, service: 'taximov', version: 22, adminReady: Boolean(process.env.ADMIN_PHONE && process.env.ADMIN_PASSWORD), backupReady: hasBackup(), timestamp: new Date().toISOString() });
});

app.post('/api/signup', async (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  const password = String(req.body?.password || '');
  if (!phone || !password) return res.status(400).json({ error: EMPTY });
  if (!/^\+?\d{10,15}$/.test(phone)) return res.status(400).json({ error: 'Telefon nömrəsini düzgün yazın.' });
  if (password.length < 8) return res.status(400).json({ error: 'Şifrə ən azı 8 simvoldan ibarət olmalıdır!' });
  if (phone === adminPhone()) return res.status(400).json({ error: 'Bu nömrə artıq qeydiyyatdan keçib! Zəhmət olmasa daxil olun.' });
  if (req.body?.consent !== true) return res.status(400).json({ error: 'Davam etmək üçün məxfilik siyasətinə razılıq verin.' });
  try {
    let duplicate = false;
    await updateUsers(users => {
      duplicate = users.some(u => u.phone === phone);
      const now = new Date().toISOString();
      return duplicate ? users : [...users, { phone, password: hashPassword(password), consent: now, date: now }];
    });
    if (duplicate) return res.status(400).json({ error: 'Bu nömrə artıq qeydiyyatdan keçib! Zəhmət olmasa daxil olun.' });
    notify(`Yeni qeydiyyat: ${phone}`);
    res.json({ success: true, message: 'Qeydiyyat uğurla tamamlandı!', token: createToken(phone) });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: 'Məlumatı yadda saxlamaq mümkün olmadı.' });
  }
});

app.post('/api/login', async (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  const password = String(req.body?.password || '');
  if (!phone || !password) return res.status(400).json({ error: EMPTY });
  if (phone === adminPhone()) {
    if (password !== process.env.ADMIN_PASSWORD) notify('🔐 Admin nömrəsi ilə səhv şifrə yazıldı.');
    if (password !== process.env.ADMIN_PASSWORD) return res.status(400).json({ error: 'Daxil edilən nömrə və ya şifrə yanlışdır!' });
    return res.json({ success: true, message: 'Giriş uğurludur!', token: createToken(phone, 'admin'), role: 'admin' });
  }
  const users = await loadUsers();
  if (!users.some(u => u.phone === phone && checkPassword(password, u.password))) {
    return res.status(400).json({ error: 'Daxil edilən nömrə və ya şifrə yanlışdır!' });
  }
  if (users.find(u => u.phone === phone).blocked) return res.status(403).json({ error: 'Hesabınız bloklanıb.' });
  await updateUsers(list => list.map(u => u.phone === phone ? { ...u, lastLogin: new Date().toISOString() } : u))
    .catch(err => console.warn(err.message));
  res.json({ success: true, message: 'Giriş uğurludur!', token: createToken(phone) });
});

app.get('/api/admin/users', requireLogin, requireAdmin, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  let storage = 'local';
  if (hasBackup()) {
    try { await readBackup(); storage = 'backup'; } catch { storage = 'error'; }
  }
  res.set('X-Storage', storage);
  res.json((await loadUsers()).map(({ phone, date, lastLogin, blocked }) => ({ phone, date, lastLogin, blocked: Boolean(blocked) })));
});

// İstifadəçi siyahısını dəyişir: həm lokal faylda, həm ehtiyat nüsxədə
const updateUsers = change => inQueue(async () => {
  const local = readLocal();
  const users = change(hasBackup() ? merge(local, await readBackup()) : local);
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
  if (hasBackup()) await backup(['SET', BACKUP_KEY_NAME, JSON.stringify(users)]);
});
const done = (res, task, message) => task
  .then(() => res.json({ success: true, message }))
  .catch(err => { console.error(err.message); res.status(500).json({ error: 'Əməliyyat alınmadı.' }); });

app.delete('/api/admin/users', requireLogin, requireAdmin, (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  done(res, updateUsers(users => users.filter(u => u.phone !== phone))
    .then(() => updateStats(s => { s.reviews = s.reviews.filter(r => r.phone !== phone); }))
    .then(() => notify(`Admin hesabı sildi: ${phone}`)), 'İstifadəçi silindi.');
});

app.patch('/api/admin/users', requireLogin, requireAdmin, (req, res) => {
  const phone = cleanPhone(req.body?.phone);
  const { password, blocked } = req.body || {};
  if (password !== undefined && String(password).length < 8) return res.status(400).json({ error: 'Şifrə ən azı 8 simvoldan ibarət olmalıdır!' });
  done(res, updateUsers(users => users.map(u => u.phone !== phone ? u : {
    ...u,
    ...(password !== undefined && { password: hashPassword(String(password)), passwordChanged: Date.now() }),
    ...(typeof blocked === 'boolean' && { blocked })
  })).then(() => {
    // Şifrənin özü heç vaxt göndərilmir
    if (password !== undefined) notify(`Şifrə dəyişdirildi: ${phone}`);
    if (typeof blocked === 'boolean') notify(`${blocked ? 'Hesab bloklandı' : 'Blok götürüldü'}: ${phone}`);
  }), 'Dəyişiklik yadda saxlanıldı.');
});

app.delete('/api/account', requireLogin, async (req, res) => {
  const user = (await loadUsers()).find(u => u.phone === req.user.phone);
  if (!user || !checkPassword(String(req.body?.password || ''), user.password)) {
    return res.status(400).json({ error: 'Şifrə yanlışdır.' });
  }
  done(res, updateUsers(users => users.filter(u => u.phone !== user.phone))
    .then(() => updateStats(s => { s.reviews = s.reviews.filter(r => r.phone !== user.phone); }))
    .then(() => notify(`İstifadəçi öz hesabını sildi: ${user.phone}`)), 'Hesabınız silindi.');
});

/* ---------- Tarif və elan ---------- */
const SETTINGS_FILE = path.join(__dirname, 'settings.json');
const DEFAULTS = { open: 71.94, km: 47.92, min: 230, yandexFee: 0, uberFee: 50, biFee: 50, bridge: 59, tunnel: 330, notice: '' };
async function loadSettings() {
  try {
    const raw = hasBackup() ? await backup(['GET', 'taximov:settings']) : fs.readFileSync(SETTINGS_FILE, 'utf8');
    return { ...DEFAULTS, ...JSON.parse(raw || '{}') };
  } catch {
    return DEFAULTS;
  }
}
app.get('/api/config', async (req, res) => {
  const settings = await loadSettings();
  const expired = settings.noticeUntil && settings.noticeUntil < istanbul().slice(0, 10);
  res.json({ ...settings, notice: expired ? '' : settings.notice });
});
app.put('/api/admin/settings', requireLogin, requireAdmin, (req, res) => {
  const settings = { notice: String(req.body?.notice || '').slice(0, 300), noticeUntil: String(req.body?.noticeUntil || '').slice(0, 10) };
  for (const key of ['open', 'km', 'min', 'yandexFee', 'uberFee', 'biFee', 'bridge', 'tunnel']) {
    const value = Number(req.body?.[key]);
    if (!(value >= 0 && value < 100000)) return res.status(400).json({ error: 'Tarif rəqəmlərini düzgün yazın.' });
    settings[key] = value;
  }
  const save = async () => {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
    if (hasBackup()) await backup(['SET', 'taximov:settings', JSON.stringify(settings)]);
  };
  done(res, save(), 'Tarif yadda saxlanıldı.');
});

/* ---------- Telegram bildirişi (opsional) ---------- */
function notify(text) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
  if (!token || !chat) return;
  // token xəta mətnində görünməsin deyə yalnız status yazılır
  axios.post(`https://api.telegram.org/bot${token}/sendMessage`, { chat_id: chat, text }, { timeout: 8000 })
    .catch(err => console.warn('Telegram:', err.response?.status || 'qoşulmadı'));
}

// Eyni xəta üçün saatda ən çox bir bildiriş
const alerted = new Map();
function alertError(label) {
  if (Date.now() - (alerted.get(label) || 0) < 36e5) return;
  alerted.set(label, Date.now());
  notify(`⚠️ Saytda xəta: ${label}`);
}

const istanbul = () => new Date(Date.now() + 3 * 36e5).toISOString(); // UTC+3
async function sendBackupFile(users, reviews) {
  const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_CHAT_ID: chat } = process.env;
  const data = { users: users.map(({ phone, date, lastLogin, blocked }) => ({ phone, date, lastLogin, blocked })), reviews };
  const form = new FormData();
  form.append('chat_id', chat);
  form.append('document', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `taximov-${istanbul().slice(0, 10)}.json`);
  const res = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: 'POST', body: form, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`Telegram ${res.status}`);
}
async function dailyReport(force) {
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) return 'Telegram qurulmayıb';
  const today = istanbul().slice(0, 10);
  if (!force && istanbul().slice(11, 13) < '21') return 'Hələ tezdir';
  const stats = await loadStats();
  if (!force && stats.lastDaily === today) return 'Bu gün göndərilib';
  const users = await loadUsers();
  const top = obj => Object.entries(obj).sort((a, b) => b[1] - a[1])[0]?.join(': ') || '-';
  const stars = stats.reviews.map(r => r.stars).filter(Boolean);
  notify([`📊 Taximov, ${today}`,
    `Yeni qeydiyyat (24 saat): ${users.filter(u => Date.now() - new Date(u.date) < 864e5).length} (cəmi ${users.length})`,
    `Bu gün qiymət axtarışı: ${stats.days?.[today] || 0}`,
    `Ən çox basılan (cəmi): ${top(stats.clicks)}`,
    `Orta ulduz: ${stars.length ? (stars.reduce((a, b) => a + b, 0) / stars.length).toFixed(1) : '-'}`,
    `Ən çox axtarılan marşrut: ${top(stats.routes)}`].join('\n'));
  const weekly = !stats.lastWeekly || Date.now() - new Date(stats.lastWeekly) > 6.5 * 864e5;
  if (weekly) await sendBackupFile(users, stats.reviews);
  await updateStats(s => { s.lastDaily = today; if (weekly) s.lastWeekly = new Date().toISOString(); });
  return 'Göndərildi';
}
const runReport = force => dailyReport(force).catch(err => { console.warn(err.message); alertError('Gündəlik xülasə'); return 'Xəta'; });
setInterval(() => runReport(false), 36e5).unref?.();

/* ---------- Rəylər və klik statistikası ---------- */
const STATS_FILE = path.join(__dirname, 'stats.json');
async function loadStats() {
  let raw = null;
  if (hasBackup()) raw = await backup(['GET', 'taximov:stats']);
  else if (fs.existsSync(STATS_FILE)) raw = fs.readFileSync(STATS_FILE, 'utf8');
  return { clicks: {}, reviews: [], routes: {}, ...JSON.parse(raw || '{}') };
}
const updateStats = change => inQueue(async () => {
  const stats = await loadStats();
  change(stats);
  fs.writeFileSync(STATS_FILE, JSON.stringify(stats), 'utf8');
  if (hasBackup()) await backup(['SET', 'taximov:stats', JSON.stringify(stats)]);
});
app.post('/api/click', requireLogin, activeUser, (req, res) => {
  const name = String(req.body?.app);
  if (!['yandex', 'uber', 'birtaxi'].includes(name)) return res.status(400).json({ error: 'Naməlum tətbiq.' });
  done(res, updateStats(s => { s.clicks[name] = (s.clicks[name] || 0) + 1; }), 'OK');
});
app.post('/api/feedback', requireLogin, activeUser, (req, res) => {
  const text = String(req.body?.text || '').trim().slice(0, 500);
  const stars = Number(req.body?.stars);
  if (![1, 2, 3, 4, 5].includes(stars)) return res.status(400).json({ error: 'Ulduz seçin.' });
  const review = { phone: req.user.phone, stars, text, date: new Date().toISOString() };
  done(res, updateStats(s => { s.reviews = [review, ...s.reviews].slice(0, 100); })
    .then(() => notify(`Yeni rəy: ${stars}★ ${review.phone}\n${text}`)), 'Rəyiniz göndərildi.');
});
app.get('/api/feedback', requireLogin, (req, res) => {
  loadStats().then(s => res.json(s.reviews.filter(r => r.phone === req.user.phone)))
    .catch(() => res.status(500).json({ error: 'Rəylər oxunmadı.' }));
});
app.patch('/api/admin/feedback', requireLogin, requireAdmin, (req, res) => {
  const { phone, date } = req.body || {};
  const reply = String(req.body?.reply || '').trim().slice(0, 500);
  if (!reply) return res.status(400).json({ error: 'Cavabı yazın.' });
  done(res, updateStats(s => {
    const review = s.reviews.find(r => r.phone === phone && r.date === date);
    if (review) review.reply = reply;
  }), 'Cavab göndərildi.');
});
// Xarici "cron" xidməti serveri oyadıb xülasəni göndərir
app.get('/api/cron', async (req, res) => {
  if (!process.env.CRON_KEY || req.query.key !== process.env.CRON_KEY) return res.status(401).json({ error: 'İcazəsiz giriş' });
  res.json({ success: true, message: await runReport(req.query.force === '1') });
});
app.post('/api/paid', requireLogin, activeUser, (req, res) => {
  const paid = Number(req.body?.paid), estimate = Number(req.body?.estimate);
  if (!(paid > 0 && paid < 100000 && estimate > 0 && estimate < 100000)) return res.status(400).json({ error: 'Məbləği düzgün yazın.' });
  done(res, updateStats(s => { s.paid = [{ paid, estimate }, ...(s.paid || [])].slice(0, 200); }), 'Təşəkkür edirik!');
});
app.get('/api/admin/stats', requireLogin, requireAdmin, (req, res) => {
  loadStats().then(s => res.json(s)).catch(() => res.status(500).json({ error: 'Statistika oxunmadı.' }));
});

// Türk ünvan qısaltmalarını açır, "No: 5" və Azərbaycan "ə" hərfini sadələşdirir
function normalizeQuery(text) {
  return text.replace(/ə/g, 'e').replace(/Ə/g, 'E')
    .replace(/(^|\s)(mah|mh)(\.|(?=\s|,|$))/gi, '$1Mahallesi ')
    .replace(/(^|\s)(cad|cd)(\.|(?=\s|,|$))/gi, '$1Caddesi ')
    .replace(/(^|\s)(sok|sk)(\.|(?=\s|,|$))/gi, '$1Sokak ')
    .replace(/(^|\s)no\s*[:.]\s*/gi, '$1')
    .replace(/\s+/g, ' ').trim();
}
async function photon(query) {
  try {
    const { data } = await axios.get(
      `https://photon.komoot.io/api/?q=${encodeURIComponent(query)}&limit=8&lang=default&lat=41.01&lon=28.98&bbox=25.6,35.8,44.8,42.2`, HTTP);
    return data.features.filter(f => f.properties.countrycode === 'TR').map(({ properties: p, geometry: g }) => ({
      name: [...new Set([p.name, p.street, p.housenumber, p.district, p.city || p.state].filter(Boolean))].join(', '),
      lat: g.coordinates[1],
      lon: g.coordinates[0]
    })).filter(r => r.name);
  } catch (err) {
    console.warn('Photon:', err.message);
    alertError('Ünvan axtarışı (Photon)');
    return [];
  }
}
async function nominatim(query) {
  try {
    const { data } = await axios.get(
      `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(query)}&countrycodes=tr&limit=8&viewbox=28.0,41.6,29.95,40.75`, HTTP);
    return data.map(d => ({ name: d.display_name, lat: Number(d.lat), lon: Number(d.lon) }));
  } catch (err) {
    console.warn('Nominatim:', err.message);
    alertError('Ünvan axtarışı (Nominatim)');
    return [];
  }
}
app.get('/api/search', async (req, res) => {
  const query = normalizeQuery(String(req.query.q || ''));
  if (query.length < 2) return res.json([]);
  let results = await photon(query);
  if (results.length < 3) results = [...results, ...await nominatim(query)];
  // Hələ tapılmayıbsa, bina nömrəsi olmadan yoxlanır
  const simple = query.replace(/\b\d+[a-z]?\b(?!\.)/gi, '').replace(/[\s,]+$/, '').trim();
  if (!results.length && simple !== query && simple.length > 1) results = await photon(simple);
  res.json([...new Map(results.map(r => [r.name, r])).values()].slice(0, 8));
});

async function getRouteData(startCoord, endCoord, waypoints = []) {
  const points = [startCoord, ...waypoints, endCoord].map(c => `${c.lon},${c.lat}`).join(';');
  try {
    const { data } = await axios.get(
      `https://router.project-osrm.org/route/v1/driving/${points}?overview=simplified&geometries=geojson`, HTTP);
    const route = data.routes[0];
    return {
      distanceKm: (route.distance / 1000).toFixed(1),
      tripDurationMinutes: Math.round(route.duration / 60),
      geometry: route.geometry.coordinates
    };
  } catch (err) {
    console.warn('OSRM:', err.message);
    alertError('Marşrut hesablanması (OSRM)');
    return null;
  }
}

// Sarı taksi tarifi + xidmət haqqı (TL). Admin paneldən dəyişdirilir.
function calculateTaxiPrices(distanceKm, tripDurationMinutes, t = DEFAULTS) {
  const dist = Number(distanceKm), tripTime = tripDurationMinutes;
  const trafficCost = Math.max(0, tripTime - Math.round(dist * 1.8)) * 3.5;
  const meter = Math.max(t.min, t.open + dist * t.km + trafficCost);
  const service = (name, fee) => ({ name, fee, price: (meter + fee).toFixed(2), tripDuration: tripTime });
  return { yandex: service('Yandex Go', t.yandexFee), uber: service('Uber', t.uberFee), birtaxi: service('BiTaksi', t.biFee) };
}

// İstifadəçi öz şifrəsini dəyişir: digər cihazlardakı girişlər bağlanır
app.patch('/api/account', requireLogin, activeUser, async (req, res) => {
  if (req.user.role === 'admin') return res.status(400).json({ error: 'Admin şifrəsi Render-də dəyişdirilir.' });
  const oldPassword = String(req.body?.oldPassword || '');
  const newPassword = String(req.body?.newPassword || '');
  if (newPassword.length < 8) return res.status(400).json({ error: 'Şifrə ən azı 8 simvoldan ibarət olmalıdır!' });
  try {
    const user = (await loadUsers()).find(u => u.phone === req.user.phone);
    if (!user || !checkPassword(oldPassword, user.password)) return res.status(400).json({ error: 'Şifrə yanlışdır.' });
    await updateUsers(users => users.map(u => u.phone !== user.phone ? u
      : { ...u, password: hashPassword(newPassword), passwordChanged: Date.now() }));
    notify(`İstifadəçi şifrəsini dəyişdi: ${user.phone}`);
    res.json({ success: true, message: 'Şifrəniz dəyişdirildi.', token: createToken(user.phone) });
  } catch (err) {
    console.error(err.message);
    res.status(500).json({ error: 'Əməliyyat alınmadı.' });
  }
});

app.post('/api/compare', requireLogin, activeUser, async (req, res) => {
  const { startCoord, endCoord, pickupName, dropoffName } = req.body || {};
  const waypoints = Array.isArray(req.body?.waypoints) ? req.body.waypoints : []; // ara ünvanlar
  const valid = c => c && [c.lat, c.lon].every(v => v !== null && v !== '' && Number.isFinite(Number(v)));
  if (!valid(startCoord) || !valid(endCoord) || waypoints.length > 2 || !waypoints.every(valid)) {
    return res.status(400).json({ error: 'Zəhmət olmasa həm Haradan, həm də Haraya yerlərini seçin.' });
  }
  const numbers = c => ({ lat: Number(c.lat), lon: Number(c.lon) });
  const route = await getRouteData(numbers(startCoord), numbers(endCoord), waypoints.map(numbers));
  if (!route) return res.status(500).json({ error: 'Məsafə və marşrutu hesablamaq mümkün olmadı.' });
  // Statistikada yalnız ünvanın ilk hissəsi saxlanır, nömrəsiz
  const short = name => String(name || '?').split(',')[0].slice(0, 60);
  updateStats(s => {
    const today = istanbul().slice(0, 10);
    s.days = Object.fromEntries(Object.entries({ ...s.days, [today]: (s.days?.[today] || 0) + 1 }).slice(-14));
    const key = `${short(pickupName)} → ${short(dropoffName)}`;
    s.routes[key] = (s.routes[key] || 0) + 1;
    s.routes = Object.fromEntries(Object.entries(s.routes).sort((a, b) => b[1] - a[1]).slice(0, 200));
  }).catch(err => console.warn(err.message));
  res.json({
    ...route,
    pickup: pickupName,
    dropoff: dropoffName,
    services: calculateTaxiPrices(route.distanceKm, route.tripDurationMinutes, await loadSettings())
  });
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Route tapılmadı', path: req.originalUrl });
});

// users.json və server.js brauzerdən açılmasın
app.use((req, res, next) => ['/', '/index.html', '/manifest.json', '/icon.svg', '/sw.js', '/icon-192.png', '/icon-512.png'].includes(req.path) ? next() : res.sendStatus(404));
app.use(express.static(__dirname, { setHeaders: res => res.set('Cache-Control', 'no-cache') }));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

app.listen(PORT, () => console.log(`Server uğurla işləyir: http://localhost:${PORT}`));
