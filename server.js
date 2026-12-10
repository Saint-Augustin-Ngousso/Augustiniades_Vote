'use strict';
/* Les Augustiniades – site de vote
 * Node.js + Express + SQLite (better-sqlite3) + SSE
 */
const express = require('express');
const multer = require('multer');
const Database = require('better-sqlite3');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');
const QRCode = require('qrcode');

// ---------------------------------------------------------------- Config
const env = process.env;
const PORT = +env.PORT || 3000;
const ADMIN_PASS = env.ADMIN_PASSWORD || 'augustin2026';
const SALT = env.SALT || 'change-me';
const PUBLIC_URL = (env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const TURNSTILE_SITEKEY = env.TURNSTILE_SITEKEY || '';
const TURNSTILE_SECRET = env.TURNSTILE_SECRET || '';
const DATA_DIR = env.DATA_DIR || __dirname;
const UPLOADS = path.join(DATA_DIR, 'uploads');
const TMP = path.join(UPLOADS, '.tmp');
fs.mkdirSync(TMP, { recursive: true });
if (ADMIN_PASS === 'augustin2026' || SALT === 'change-me') console.warn('⚠  ADMIN_PASSWORD / SALT par défaut : à changer en production.');

const hmac = (s) => crypto.createHmac('sha256', SALT).update(String(s)).digest('hex');
const hash = (s) => hmac('h:' + s).slice(0, 32);
const LIVE_KEY = hmac('live-key').slice(0, 24);
const ASSET_V = Date.now().toString(36);

// ---------------------------------------------------------------- Base de données
const db = new Database(path.join(DATA_DIR, 'data.db'));
db.pragma('journal_mode = WAL');
db.pragma('synchronous = NORMAL');
db.pragma('foreign_keys = ON');
db.exec(`
create table if not exists choirs(
  id integer primary key autoincrement,
  name text not null,
  description text default '',
  photo_path text, thumb_path text, video_path text, youtube_url text,
  position integer default 0,
  created_at text default (datetime('now'))
);
create table if not exists votes(
  id integer primary key autoincrement,
  choir_id integer not null references choirs(id) on delete cascade,
  voter_token text, fingerprint_hash text, ip_hash text,
  created_at text default (datetime('now')),
  cancelled integer default 0
);
create index if not exists votes_token on votes(voter_token);
create index if not exists votes_ip on votes(ip_hash);
create index if not exists votes_fp on votes(fingerprint_hash);
create index if not exists votes_choir on votes(choir_id, cancelled);
create table if not exists settings(key text primary key, value text);
create table if not exists blocked(id integer primary key autoincrement, reason text, ip_hash text, created_at text default (datetime('now')));
`);

const DEFAULTS = {
  votes_open: '1', results_visible: '0', live_enabled: '1', live_mode: 'ranking',
  ip_limit: '10', fp_block: '0', video_source: 'server',
  title: 'Les Augustiniades', subtitle: 'Le grand concours des chorales de la paroisse Saint-Augustin de Ngousso',
};
const qSetting = db.prepare('select value from settings where key=?');
const qSetSetting = db.prepare('insert into settings(key,value) values(?,?) on conflict(key) do update set value=excluded.value');
for (const [k, v] of Object.entries(DEFAULTS)) if (!qSetting.get(k)) qSetSetting.run(k, v);
const S = (k) => (qSetting.get(k) || {}).value ?? DEFAULTS[k];
const settings = () => ({
  votes_open: S('votes_open') === '1', results_visible: S('results_visible') === '1',
  live_enabled: S('live_enabled') === '1', live_mode: S('live_mode'),
  ip_limit: +S('ip_limit') || 10, fp_block: S('fp_block') === '1', video_source: S('video_source'),
  title: S('title'), subtitle: S('subtitle'),
});

const qChoirs = db.prepare('select id,name,description,photo_path,thumb_path,video_path,youtube_url,position from choirs order by position,id');
const qChoir = db.prepare('select * from choirs where id=?');

// Résultats mis en cache, invalidés à chaque changement
let resultsCache = null;
function results() {
  if (resultsCache) return resultsCache;
  const rows = db.prepare(`select c.id,c.name,c.thumb_path as thumb,count(v.id) as votes
    from choirs c left join votes v on v.choir_id=c.id and v.cancelled=0
    group by c.id order by votes desc, c.position, c.id`).all();
  const total = rows.reduce((s, r) => s + r.votes, 0);
  return (resultsCache = { total, rows: rows.map((r) => ({ ...r, pct: total ? Math.round((r.votes * 1000) / total) / 10 : 0 })) });
}

// ---------------------------------------------------------------- Temps réel (SSE)
const liveClients = new Set();
let pending = null;
function livePayload() { const s = settings(); return { ...results(), mode: s.live_mode, enabled: s.live_enabled, title: s.title, votes_open: s.votes_open }; }
function changed() {
  resultsCache = null;
  if (pending) return;
  pending = setTimeout(() => {           // regroupe les votes rapprochés (300 ms)
    pending = null;
    const msg = `data: ${JSON.stringify(livePayload())}\n\n`;
    for (const c of liveClients) c.write(msg);
  }, 300);
}
setInterval(() => { for (const c of liveClients) c.write(': ping\n\n'); }, 20000).unref();

// ---------------------------------------------------------------- Utilitaires HTTP
const app = express();
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');
app.use(express.json({ limit: '50kb' }));
app.use((req, res, next) => {
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN' });
  next();
});
const cookies = (req) => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => { const i = c.indexOf('='); return [c.slice(0, i), decodeURIComponent(c.slice(i + 1))]; }));
const secure = PUBLIC_URL.startsWith('https') ? '; Secure' : '';
const setCookie = (res, name, val, maxAge, extra = '') => res.append('Set-Cookie', `${name}=${encodeURIComponent(val)}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax${secure}${extra}`);
const clientIp = (req) => req.ip || req.socket.remoteAddress || '';

// Limitation de débit très simple en mémoire
const buckets = new Map();
function rateLimited(key, windowMs, max = 1) {
  const now = Date.now(), b = buckets.get(key);
  if (!b || now - b.t > windowMs) { buckets.set(key, { t: now, n: 1 }); return false; }
  return ++b.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, b] of buckets) if (now - b.t > 600000) buckets.delete(k); }, 60000).unref();

// ---------------------------------------------------------------- Authentification admin
const sign = (v) => `${v}.${hmac('sess:' + v).slice(0, 40)}`;
const verify = (s) => { if (!s) return null; const i = s.lastIndexOf('.'); const v = s.slice(0, i); return s && sign(v) === s ? v : null; };
const isAdmin = (req) => { const v = verify(cookies(req).adm); return v && v.startsWith('admin:') && +v.split(':')[1] > Date.now(); };
const isLive = (req) => isAdmin(req) || verify(cookies(req).lv) === 'live:' + LIVE_KEY;
function requireAdmin(req, res, next) { if (isAdmin(req)) return next(); res.status(401).json({ error: 'Session expirée, reconnectez-vous.' }); }

app.post('/api/admin/login', (req, res) => {
  if (rateLimited('login:' + clientIp(req), 60000, 8)) return res.status(429).json({ error: 'Trop de tentatives. Patientez une minute.' });
  const p = String(req.body.password || '');
  const ok = p.length === ADMIN_PASS.length && crypto.timingSafeEqual(Buffer.from(p), Buffer.from(ADMIN_PASS));
  if (!ok) return res.status(401).json({ error: 'Mot de passe incorrect.' });
  setCookie(res, 'adm', sign('admin:' + (Date.now() + 7 * 864e5)), 7 * 86400, '');
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => { setCookie(res, 'adm', '', 0); res.json({ ok: true }); });

// ---------------------------------------------------------------- Pages HTML
const page = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8').replaceAll('__V__', ASSET_V);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function sendIndex(req, res) {
  const s = settings();
  let title = s.title, desc = s.subtitle, img = PUBLIC_URL + '/og.png';
  const m = req.path.match(/^\/chorale\/(\d+)/);
  if (m) { const c = qChoir.get(+m[1]); if (c) { title = `Votez pour ${c.name} – ${s.title}`; desc = (c.description || desc).slice(0, 180); if (c.photo_path) img = PUBLIC_URL + c.photo_path; } }
  const og = `<title>${esc(title)}</title><meta name="description" content="${esc(desc)}">
<meta property="og:type" content="website"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(img)}"><meta property="og:url" content="${esc(PUBLIC_URL + req.path)}"><meta name="twitter:card" content="summary_large_image">`;
  res.set('Cache-Control', 'no-cache').type('html').send(page('public/index.html').replace('<!--OG-->', og));
}
app.get(['/', '/chorale/:id', '/merci', '/resultats'], sendIndex);
app.get('/admin', (req, res) => res.set('Cache-Control', 'no-store').type('html').send(page('private/admin.html')));
app.get('/live', (req, res) => {
  if (req.query.k) {
    if (req.query.k !== LIVE_KEY) return res.status(403).type('html').send(page('private/live-denied.html'));
    setCookie(res, 'lv', sign('live:' + LIVE_KEY), 30 * 86400);
    return res.redirect('/live');
  }
  if (!isLive(req)) return res.status(403).type('html').send(page('private/live-denied.html'));
  res.set('Cache-Control', 'no-store').type('html').send(page('private/live.html'));
});

// ---------------------------------------------------------------- API publique
const publicChoir = (c, s) => ({
  id: c.id, name: c.name, description: c.description, photo: c.photo_path, thumb: c.thumb_path,
  video: s.video_source === 'youtube' && c.youtube_url ? null : c.video_path,
  youtube: s.video_source === 'youtube' || !c.video_path ? youtubeId(c.youtube_url) : null,
});
function youtubeId(u) { if (!u) return null; const m = String(u).match(/(?:youtu\.be\/|v=|embed\/|shorts\/)([\w-]{11})/); return m ? m[1] : null; }
function hasVoted(req) {
  const t = cookies(req).vt;
  return !!(t && db.prepare('select 1 from votes where voter_token=? and cancelled=0').get(t));
}
function publicState(req) {
  const s = settings();
  return { title: s.title, subtitle: s.subtitle, votes_open: s.votes_open, results_visible: s.results_visible, turnstile: TURNSTILE_SITEKEY || null, voted: hasVoted(req) };
}
app.get('/api/state', (req, res) => res.set('Cache-Control', 'no-store').json(publicState(req)));
app.get('/api/choirs', (req, res) => { const s = settings(); res.set('Cache-Control', 'no-store').json({ ...publicState(req), choirs: qChoirs.all().map((c) => publicChoir(c, s)) }); });
app.get('/api/choirs/:id', (req, res) => {
  const c = qChoir.get(+req.params.id);
  if (!c) return res.status(404).json({ error: 'Cette chorale est introuvable.' });
  res.set('Cache-Control', 'no-store').json({ ...publicState(req), choir: publicChoir(c, settings()) });
});
app.get('/api/results', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!settings().results_visible && !isAdmin(req)) return res.json({ hidden: true, votes_open: settings().votes_open });
  res.json({ ...results(), votes_open: settings().votes_open });
});

async function turnstileOk(token, ip) {
  if (!TURNSTILE_SECRET) return true;
  if (!token) return false;
  try {
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(8000),
    });
    return !!(await r.json()).success;
  } catch { return true; } // Cloudflare injoignable : on ne bloque pas les vrais votants
}

const qBlock = db.prepare('insert into blocked(reason,ip_hash) values(?,?)');
const castVote = db.transaction((cid, token, fp, ip, s) => {
  if (db.prepare('select 1 from votes where cancelled=0 and voter_token=?').get(token)) return { code: 409, reason: 'token', error: 'Vous avez déjà voté, merci !' };
  if (s.fp_block && fp && db.prepare('select 1 from votes where cancelled=0 and fingerprint_hash=? and ip_hash=?').get(fp, ip))
    return { code: 409, reason: 'fingerprint', error: 'Vous avez déjà voté depuis cet appareil, merci !' };
  if (db.prepare('select count(*) n from votes where cancelled=0 and ip_hash=?').get(ip).n >= s.ip_limit)
    return { code: 429, reason: 'ip', error: 'Trop de votes ont déjà été envoyés depuis cette connexion internet. Essayez avec les données mobiles de votre téléphone.' };
  db.prepare('insert into votes(choir_id,voter_token,fingerprint_hash,ip_hash) values(?,?,?,?)').run(cid, token, fp, ip);
  return { ok: true };
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.post('/api/vote', async (req, res) => {
  const ipRaw = clientIp(req), ip = hash('ip:' + ipRaw);
  if (rateLimited('vote:' + ip, 3000)) return res.status(429).json({ error: 'Patientez quelques secondes avant de réessayer.' });
  const s = settings();
  if (!s.votes_open) return res.status(403).json({ error: 'Les votes sont fermés pour le moment.' });
  const cid = +req.body.choir_id;
  if (!qChoir.get(cid)) return res.status(400).json({ error: 'Cette chorale est introuvable.' });
  if (!(await turnstileOk(req.body.turnstile, ipRaw))) { qBlock.run('captcha', ip); return res.status(403).json({ error: 'La vérification anti-robot a échoué. Rechargez la page et réessayez.' }); }
  const c = cookies(req).vt, ls = String(req.body.lt || '');
  const token = UUID.test(c || '') ? c : UUID.test(ls) ? ls : crypto.randomUUID();
  const fpRaw = String(req.body.fp || '').slice(0, 128);
  const fp = fpRaw ? hash('fp:' + fpRaw) : null;
  const r = castVote(cid, token, fp, ip, s);
  if (!r.ok) { qBlock.run(r.reason, ip); if (r.reason !== 'ip') setCookie(res, 'vt', token, 31536000); return res.status(r.code).json({ error: r.error, already: r.code === 409 }); }
  setCookie(res, 'vt', token, 31536000);
  res.json({ ok: true, token });
  changed();
});

// ---------------------------------------------------------------- QR code
app.get('/qr.svg', async (req, res) => {
  const svg = await QRCode.toString(PUBLIC_URL, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: req.query.light ? '#ffffff' : '#14213d', light: '#0000' } });
  res.set('Cache-Control', 'public, max-age=3600').type('image/svg+xml').send(svg);
});

// ---------------------------------------------------------------- Écran live (SSE)
app.get('/api/live/ping', (req, res) => res.status(isLive(req) ? 200 : 401).json({}));
app.get('/api/live/stream', (req, res) => {
  if (!isLive(req)) return res.status(401).end();
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 2000\n');
  res.write(`data: ${JSON.stringify(livePayload())}\n\n`);
  liveClients.add(res);
  req.on('close', () => liveClients.delete(res));
});

// ---------------------------------------------------------------- API admin
app.use('/api/admin', requireAdmin);

app.get('/api/admin/state', (req, res) => {
  const s = settings();
  const choirs = qChoirs.all();
  const r = results();
  const stat = Object.fromEntries(r.rows.map((x) => [x.id, x]));
  const cancelled = db.prepare('select count(*) n from votes where cancelled=1').get().n;
  const blocked = db.prepare('select reason, count(*) n from blocked group by reason').all();
  const lastHour = db.prepare("select count(*) n from votes where cancelled=0 and created_at > datetime('now','-1 hour')").get().n;
  const voters = db.prepare('select count(distinct ip_hash) n from votes where cancelled=0').get().n;
  const timeline = db.prepare(`select strftime('%Y-%m-%d %H:', created_at) || printf('%02d', (cast(strftime('%M', created_at) as integer)/15)*15) as t, count(*) n
    from votes where cancelled=0 and created_at > datetime('now','-24 hours') group by t order by t`).all();
  res.json({
    settings: s, total: r.total, cancelled, blocked, lastHour, voters, timeline,
    live_url: `${PUBLIC_URL}/live?k=${LIVE_KEY}`, public_url: PUBLIC_URL, turnstile: !!TURNSTILE_SECRET,
    choirs: choirs.map((c) => ({ ...c, votes: stat[c.id]?.votes || 0, pct: stat[c.id]?.pct || 0 })),
  });
});

app.post('/api/admin/settings', (req, res) => {
  const b = req.body, allowed = {
    votes_open: (v) => (v ? '1' : '0'), results_visible: (v) => (v ? '1' : '0'), live_enabled: (v) => (v ? '1' : '0'), fp_block: (v) => (v ? '1' : '0'),
    live_mode: (v) => (['ranking', 'suspense', 'podium'].includes(v) ? v : null),
    video_source: (v) => (['server', 'youtube'].includes(v) ? v : null),
    ip_limit: (v) => (Number.isInteger(+v) && +v >= 1 && +v <= 1000 ? String(+v) : null),
    title: (v) => String(v).trim().slice(0, 80) || null, subtitle: (v) => String(v).trim().slice(0, 200),
  };
  for (const k in allowed) if (k in b) { const v = allowed[k](b[k]); if (v !== null) qSetSetting.run(k, v); }
  changed();
  res.json(settings());
});

// Envoi de fichiers
const upload = multer({
  storage: multer.diskStorage({ destination: TMP, filename: (r, f, cb) => cb(null, crypto.randomBytes(8).toString('hex')) }),
  limits: { fileSize: 600 * 1024 * 1024, files: 2 },
  fileFilter: (req, f, cb) => {
    if (f.fieldname === 'photo' && /^image\//.test(f.mimetype)) return cb(null, true);
    if (f.fieldname === 'video' && /^video\//.test(f.mimetype)) return cb(null, true);
    cb(new Error(f.fieldname === 'photo' ? 'La photo doit être une image (JPG, PNG, WebP…).' : 'La vidéo doit être un fichier vidéo (MP4 conseillé).'));
  },
}).fields([{ name: 'photo', maxCount: 1 }, { name: 'video', maxCount: 1 }]);
const withUpload = (fn) => (req, res) => upload(req, res, async (err) => {
  const cleanup = () => Object.values(req.files || {}).flat().forEach((f) => fs.rm(f.path, { force: true }, () => {}));
  if (err) { cleanup(); return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Fichier trop lourd (600 Mo maximum). Compressez la vidéo en 720p.' : err.message }); }
  try { await fn(req, res); } catch (e) { console.error(e); res.status(500).json({ error: 'Erreur pendant le traitement : ' + e.message }); } finally { cleanup(); }
});
const rand = () => Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
async function savePhoto(f) {
  const base = rand();
  const img = sharp(f.path, { failOn: 'none' }).rotate();
  await img.clone().resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toFile(path.join(UPLOADS, base + '.webp'));
  await img.clone().resize({ width: 640, height: 480, fit: 'cover' }).webp({ quality: 74 }).toFile(path.join(UPLOADS, base + '-t.webp'));
  return { photo_path: `/uploads/${base}.webp`, thumb_path: `/uploads/${base}-t.webp` };
}
function saveVideo(f) {
  const ext = (path.extname(f.originalname).toLowerCase().match(/^\.(mp4|m4v|webm|mov)$/) || ['.mp4'])[0];
  const name = rand() + ext;
  fs.renameSync(f.path, path.join(UPLOADS, name));
  return `/uploads/${name}`;
}
const removeFile = (p) => { if (p && p.startsWith('/uploads/')) fs.rm(path.join(UPLOADS, path.basename(p)), { force: true }, () => {}); };

app.post('/api/admin/choirs', withUpload(async (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 120);
  if (!name) return res.status(400).json({ error: 'Le nom de la chorale est obligatoire.' });
  const p = req.files?.photo?.[0] ? await savePhoto(req.files.photo[0]) : {};
  const v = req.files?.video?.[0] ? saveVideo(req.files.video[0]) : null;
  const info = db.prepare(`insert into choirs(name,description,photo_path,thumb_path,video_path,youtube_url,position)
    values(?,?,?,?,?,?,(select coalesce(max(position),0)+1 from choirs))`)
    .run(name, String(req.body.description || '').slice(0, 4000), p.photo_path || null, p.thumb_path || null, v, String(req.body.youtube_url || '').trim() || null);
  changed();
  res.json({ ok: true, id: info.lastInsertRowid });
}));

app.put('/api/admin/choirs/:id', withUpload(async (req, res) => {
  const c = qChoir.get(+req.params.id);
  if (!c) return res.status(404).json({ error: 'Chorale introuvable.' });
  const name = String(req.body.name ?? c.name).trim().slice(0, 120) || c.name;
  let { photo_path, thumb_path, video_path } = c;
  if (req.files?.photo?.[0]) { removeFile(photo_path); removeFile(thumb_path); ({ photo_path, thumb_path } = await savePhoto(req.files.photo[0])); }
  else if (req.body.remove_photo === '1') { removeFile(photo_path); removeFile(thumb_path); photo_path = thumb_path = null; }
  if (req.files?.video?.[0]) { removeFile(video_path); video_path = saveVideo(req.files.video[0]); }
  else if (req.body.remove_video === '1') { removeFile(video_path); video_path = null; }
  db.prepare('update choirs set name=?,description=?,photo_path=?,thumb_path=?,video_path=?,youtube_url=? where id=?')
    .run(name, String(req.body.description ?? c.description).slice(0, 4000), photo_path, thumb_path, video_path, String(req.body.youtube_url ?? c.youtube_url ?? '').trim() || null, c.id);
  changed();
  res.json({ ok: true });
}));

app.delete('/api/admin/choirs/:id', (req, res) => {
  const c = qChoir.get(+req.params.id);
  if (!c) return res.status(404).json({ error: 'Chorale introuvable.' });
  db.prepare('delete from votes where choir_id=?').run(c.id);
  db.prepare('delete from choirs where id=?').run(c.id);
  [c.photo_path, c.thumb_path, c.video_path].forEach(removeFile);
  changed();
  res.json({ ok: true });
});

app.post('/api/admin/choirs/order', (req, res) => {
  const ids = (req.body.ids || []).map(Number).filter(Boolean);
  const st = db.prepare('update choirs set position=? where id=?');
  db.transaction(() => ids.forEach((id, i) => st.run(i + 1, id)))();
  changed();
  res.json({ ok: true });
});

// Journal & votes suspects
app.get('/api/admin/votes', (req, res) => {
  const limit = Math.min(+req.query.limit || 200, 2000);
  const log = db.prepare(`select v.id, v.choir_id, c.name as choir, v.created_at, substr(v.ip_hash,1,8) as ip, substr(v.fingerprint_hash,1,8) as fp, v.cancelled
    from votes v join choirs c on c.id=v.choir_id order by v.id desc limit ?`).all(limit);
  const byIp = db.prepare(`select v.ip_hash as k, substr(v.ip_hash,1,8) as short, count(*) n, min(v.created_at) first, max(v.created_at) last,
      group_concat(distinct c.name) choirs from votes v join choirs c on c.id=v.choir_id where v.cancelled=0 group by v.ip_hash having n>=3 order by n desc limit 50`).all();
  const byFp = db.prepare(`select v.fingerprint_hash as k, substr(v.fingerprint_hash,1,8) as short, count(*) n, min(v.created_at) first, max(v.created_at) last,
      group_concat(distinct c.name) choirs from votes v join choirs c on c.id=v.choir_id where v.cancelled=0 and v.fingerprint_hash is not null group by v.fingerprint_hash having n>=2 order by n desc limit 50`).all();
  const bursts = db.prepare(`select v.ip_hash as k, substr(v.ip_hash,1,8) as short, strftime('%Y-%m-%d %H:%M', v.created_at) as minute, count(*) n, group_concat(distinct c.name) choirs
      from votes v join choirs c on c.id=v.choir_id where v.cancelled=0 group by v.ip_hash, minute having n>=3 order by n desc limit 50`).all();
  res.json({ log, byIp, byFp, bursts });
});
app.post('/api/admin/votes/cancel', (req, res) => {
  const { ids, ip, fp, restore } = req.body, flag = restore ? 0 : 1;
  let n = 0;
  if (Array.isArray(ids)) { const st = db.prepare('update votes set cancelled=? where id=?'); db.transaction(() => ids.forEach((id) => (n += st.run(flag, +id).changes)))(); }
  if (ip) n += db.prepare('update votes set cancelled=? where ip_hash=?').run(flag, String(ip)).changes;
  if (fp) n += db.prepare('update votes set cancelled=? where fingerprint_hash=?').run(flag, String(fp)).changes;
  changed();
  res.json({ ok: true, n });
});
app.post('/api/admin/reset', (req, res) => {
  if (req.body.confirm !== 'EFFACER') return res.status(400).json({ error: 'Confirmation manquante.' });
  db.exec('delete from votes; delete from blocked;');
  changed();
  res.json({ ok: true });
});
app.post('/api/admin/purge', (req, res) => {
  db.exec('update votes set ip_hash=null, fingerprint_hash=null, voter_token=null; delete from blocked;');
  res.json({ ok: true });
});

// Exports
const csv = (rows) => '﻿' + rows.map((r) => r.map((x) => (/[",;\n]/.test(String(x ?? '')) ? `"${String(x).replace(/"/g, '""')}"` : x ?? '')).join(';')).join('\r\n');
app.get('/api/admin/export.csv', (req, res) => {
  const r = results();
  res.set('Content-Disposition', 'attachment; filename="augustiniades-resultats.csv"').type('text/csv')
    .send(csv([['Rang', 'Chorale', 'Votes', 'Pourcentage'], ...r.rows.map((x, i) => [i + 1, x.name, x.votes, String(x.pct).replace('.', ',') + ' %']), [], ['', 'Total', r.total, '']]));
});
app.get('/api/admin/votes.csv', (req, res) => {
  const rows = db.prepare('select v.id, v.created_at, c.name, v.ip_hash, v.fingerprint_hash, v.cancelled from votes v join choirs c on c.id=v.choir_id order by v.id').all();
  res.set('Content-Disposition', 'attachment; filename="augustiniades-journal-votes.csv"').type('text/csv')
    .send(csv([['ID', 'Date (UTC)', 'Chorale', 'IP hachée', 'Empreinte hachée', 'Annulé'], ...rows.map((x) => [x.id, x.created_at, x.name, x.ip_hash, x.fingerprint_hash, x.cancelled ? 'oui' : 'non'])]));
});
app.get('/api/admin/backup', async (req, res) => {
  const f = path.join(TMP, 'backup-' + rand() + '.db');
  await db.backup(f);
  res.download(f, `augustiniades-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.db`, () => fs.rm(f, { force: true }, () => {}));
});

// ---------------------------------------------------------------- Fichiers statiques
app.use('/uploads', express.static(UPLOADS, { maxAge: '30d', immutable: true, index: false, dotfiles: 'ignore' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h', index: false }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Introuvable' }));
app.use((req, res) => res.redirect('/'));
app.use((err, req, res, next) => { console.error(err); res.status(err.status || 500).json({ error: err.status === 400 ? 'Requête invalide.' : 'Erreur interne du serveur.' }); });

app.listen(PORT, '127.0.0.1' === env.HOST ? '127.0.0.1' : env.HOST || '0.0.0.0', () =>
  console.log(`Augustiniades sur ${PUBLIC_URL} (port ${PORT}) – admin: /admin – écran live: /live?k=${LIVE_KEY}`));
