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
const rapport = require('./rapport');
const paiement = require('./paiement');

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
create table if not exists jurors(id integer primary key autoincrement, name text not null, position integer default 0);
create table if not exists criteria(id integer primary key autoincrement, name text not null, max_points real not null default 20, position integer default 0);
create table if not exists scores(
  choir_id integer not null references choirs(id) on delete cascade,
  juror_id integer not null references jurors(id) on delete cascade,
  criterion_id integer not null references criteria(id) on delete cascade,
  value real not null, updated_at text default (datetime('now')),
  primary key(choir_id, juror_id, criterion_id)
);
create table if not exists admin_log(id integer primary key autoincrement, action text, detail text, n integer, created_at text default (datetime('now')));
create table if not exists clergy_scores(choir_id integer primary key references choirs(id) on delete cascade, value real not null, updated_at text default (datetime('now')));
`);
// Migrations additives : catégorie (classique / langue) des chorales et des critères
const hasCol = (t, c) => db.prepare(`pragma table_info(${t})`).all().some((x) => x.name === c);
if (!hasCol('choirs', 'category')) db.exec('alter table choirs add column category text');
if (!hasCol('criteria', 'category')) db.exec('alter table criteria add column category text');
const CATS = { classique: 'Classique', langue: 'En langue' };
// Catégories selon le règlement intérieur 2026 (article 2)
const CLASSIQUES = /joseph|saint[- ]augustin|michael youth|ch(œ|oe)ur des anges|our lady|cadets/i;
for (const c of db.prepare('select id,name from choirs where category is null').all())
  db.prepare('update choirs set category=? where id=?').run(CLASSIQUES.test(c.name) ? 'classique' : 'langue', c.id);
// Grille de notation du règlement (article 4) : 60 points par catégorie
if (!db.prepare('select count(*) n from criteria').get().n) {
  const ins = db.prepare('insert into criteria(name,max_points,category,position) values(?,?,?,?)');
  const grid = { classique: [['Timing', 5], ['Tenue vestimentaire', 5], ['Posture scénique', 5], ['Harmonie vocale', 15], ['Choix du chant', 10], ['Direction technique', 20]],
    langue: [['Timing', 5], ['Tenue vestimentaire', 5], ['Posture scénique', 20], ['Harmonie vocale', 10], ['Choix du chant', 10], ['Direction technique', 10]] };
  let i = 0; for (const cat in grid) for (const [n, m] of grid[cat]) ins.run(n, m, cat, ++i);
}
const logAction = (action, detail = '', n = null) => db.prepare('insert into admin_log(action,detail,n) values(?,?,?)').run(action, String(detail).slice(0, 300), n);

const DEFAULTS = {
  votes_open: '1', results_visible: '0', live_enabled: '1', live_mode: 'ranking',
  ip_limit: '10', fp_block: '0', video_source: 'server',
  title: 'Les Augustiniades', subtitle: 'Le grand concours des chorales de la paroisse Saint-Augustin de Ngousso',
  fp_rate_max: '3', device_once: '1', w_jury: '70', w_online: '20', w_clergy: '10', clergy_max: '10', online_method: 'share',
  facebook_url: 'https://www.facebook.com/share/r/1AGtyx4T1x/', tiktok_url: 'https://www.tiktok.com/@cppjn4',
  podium_count: '3', podium_step: '0', podium_snapshot: '', awards: '{}', live_scores: '0', palmares_public: '0',
  vote_mode: 'free', vote_price: '100', votes_closed_at: '0', packs_seeded: '0',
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
  fp_rate_max: +S('fp_rate_max') || 0, device_once: S('device_once') === '1',
  w_jury: +S('w_jury') || 0, w_online: +S('w_online') || 0, w_clergy: +S('w_clergy') || 0, clergy_max: +S('clergy_max') || 10, online_method: S('online_method'),
  facebook_url: S('facebook_url'), tiktok_url: S('tiktok_url'),
  podium_count: Math.min(3, Math.max(1, +S('podium_count') || 3)), podium_step: +S('podium_step') || 0, live_scores: S('live_scores') === '1', palmares_public: S('palmares_public') === '1',
  vote_mode: S('vote_mode'), vote_price: +S('vote_price') || 100,
});
const Pay = paiement({ db, env, publicUrl: PUBLIC_URL, S, setSetting: (k, v) => qSetSetting.run(k, v), logAction, changed: () => changed() });

// ---------------------------------------------------------------- Classement final (règlement : prestation 70 % + vote en ligne 20 % + clergé 10 %)
const r2 = (x) => Math.round(x * 100) / 100;
function finalResults() {
  const s = settings(), r = results();
  const jurors = db.prepare('select id,name from jurors order by position,id').all();
  const criteria = db.prepare('select id,name,max_points,category from criteria order by position,id').all();
  const critOf = (cat) => criteria.filter((k) => !k.category || k.category === cat);
  const cats = Object.fromEntries(db.prepare('select id,category from choirs').all().map((c) => [c.id, c.category]));
  const sc = db.prepare('select choir_id, juror_id, criterion_id, value from scores').all();
  const clergy = Object.fromEntries(db.prepare('select choir_id, value from clergy_scores').all().map((x) => [x.choir_id, x.value]));
  const maxVotes = Math.max(0, ...r.rows.map((x) => x.votes));
  const W = s.w_jury + s.w_online + s.w_clergy || 100;
  const rows = r.rows.map((c) => {
    const cat = cats[c.id] || 'langue', crit = critOf(cat), maxTotal = crit.reduce((a, k) => a + k.max_points, 0);
    const ids = new Set(crit.map((k) => k.id));
    const totals = jurors.map((j) => { const v = sc.filter((x) => x.choir_id === c.id && x.juror_id === j.id && ids.has(x.criterion_id)); return v.length === crit.length && crit.length ? v.reduce((a, x) => a + x.value, 0) : null; }).filter((x) => x !== null);
    const juryAvg = totals.length ? totals.reduce((a, x) => a + x, 0) / totals.length : null;   // moyenne des jurés, sur le barème (60)
    const juryNote = juryAvg === null || !maxTotal ? null : (juryAvg / maxTotal) * 100;
    const onlineNote = s.online_method === 'relative' ? (maxVotes ? (c.votes / maxVotes) * 100 : 0) : r.total ? (c.votes / r.total) * 100 : 0;   // part exacte des votes totaux
    const clergyNote = clergy[c.id] === undefined ? null : (clergy[c.id] / s.clergy_max) * 100;
    const pts = { jury: ((juryNote ?? 0) * s.w_jury) / W, online: (onlineNote * s.w_online) / W, clergy: ((clergyNote ?? 0) * s.w_clergy) / W };
    return { id: c.id, name: c.name, thumb: c.thumb, category: cat, votes: c.votes, pct: c.pct,
      jury_avg: juryAvg === null ? null : r2(juryAvg), jury_max: maxTotal, jury: juryNote === null ? null : r2(juryNote), jurors_done: totals.length,
      online: r2(onlineNote), clergy_raw: clergy[c.id] ?? null, clergy: clergyNote === null ? null : r2(clergyNote),
      pts_jury: r2(pts.jury), pts_online: r2(pts.online), pts_clergy: r2(pts.clergy), final: r2(pts.jury + pts.online + pts.clergy) };
  });
  rows.sort((a, b) => b.final - a.final || (b.jury ?? 0) - (a.jury ?? 0) || b.votes - a.votes);
  rows.forEach((x, i) => (x.rank = i + 1));
  const catRank = {}; rows.forEach((x) => (x.cat_rank = catRank[x.category] = (catRank[x.category] || 0) + 1));
  const weights = { jury: s.w_jury, online: s.w_online, clergy: s.w_clergy };
  return { rows, total: r.total, weights, online_method: s.online_method, clergy_max: s.clergy_max, cats: CATS,
    jurors: jurors.length, criteria: criteria.length,
    complete: rows.every((x) => x.jurors_done === jurors.length && jurors.length > 0 && x.clergy !== null) };
}
// ---------------------------------------------------------------- Proclamation des prix (cérémonie pas à pas)
const PRIZES = [
  { key: 'revelation', title: "Révélation musicale de l'année", type: 'single' },
  { key: 'choregraphie', title: 'Meilleure chorégraphie', type: 'single' },
  { key: 'maitre', title: 'Meilleur maître de chœur', type: 'single', person: true },
  { key: 'classique', title: 'Meilleure chorale classique', type: 'cat', cat: 'classique' },
  { key: 'langue', title: 'Meilleure chorale en langue', type: 'cat', cat: 'langue' },
  { key: 'annee', title: "Chorale de l'année", type: 'duel' },
];
const awards = () => { try { return JSON.parse(S('awards') || '{}') || {}; } catch { return {}; } };
const ordFr = (n) => (n === 1 ? '1re' : n + 'e');
const finalists = (rows) => ['classique', 'langue'].map((c) => rows.find((r) => r.category === c)).filter(Boolean);
function buildSteps(rows, count, aw, showScores) {
  const card = (id, r) => {
    const c = qChoir.get(id); if (!c) return null;
    const x = { id: c.id, name: c.name, thumb: c.thumb_path, photo: c.photo_path || c.thumb_path, category: c.category };
    if (showScores && r) Object.assign(x, { final: r.final, jury_avg: r.jury_avg, jury_max: r.jury_max, votes: r.votes, pct: r.pct });
    return x;
  };
  const steps = [];
  const titles = [];
  for (const p of PRIZES) {
    if (p.type === 'single') {
      const a = aw[p.key], w = a?.choir_id && card(a.choir_id); if (!w) continue;
      titles.push(p.title);
      const person = p.person ? String(a.person || '') : '';
      steps.push({ g: p.key, t: 'ann', title: p.title, label: `${p.title} : suspense` });
      steps.push({ g: p.key, t: 'rev', title: p.title, winner: w, person, label: `${p.title} : ${person ? person + ' – ' : ''}${w.name}` });
    } else if (p.type === 'cat') {
      const top = rows.filter((r) => r.category === p.cat).slice(0, count).map((r) => card(r.id, r)).filter(Boolean), n = top.length;
      if (!n) continue;
      titles.push(p.title);
      const base = { g: p.key, t: 'pod', title: p.title, rows: top, n };
      steps.push({ ...base, k: 0, label: `${p.title} : présentation du podium` });
      for (let k = 1; k < n; k++) steps.push({ ...base, k, label: `${p.title} : ${ordFr(n - k + 1)} place – ${top[n - k].name}` });
      steps.push({ ...base, k: n - 1, ann: true, label: `${p.title} : suspense avant la 1re place` });
      steps.push({ ...base, k: n, label: `${p.title} : 1re place – ${top[0].name}` });
    } else if (p.type === 'duel') {
      const fin = finalists(rows).map((r) => card(r.id, r)).filter(Boolean); if (fin.length < 2) continue;
      titles.push(p.title);
      const w = fin.find((f) => f.id === aw.annee?.choir_id);
      steps.push({ g: 'annee', t: 'duel', title: p.title, finalists: fin, winner: null, label: `${p.title} : les 2 finalistes (suspense)` });
      steps.push({ g: 'annee', t: 'duel', title: p.title, finalists: fin, winner: w ? w.id : null, need: !w, label: w ? `${p.title} : ${w.name}` : `${p.title} : ⚠ vainqueur pas encore choisi` });
    }
  }
  steps.unshift({ g: 'open', t: 'open', prizes: titles, label: 'Ouverture : « Proclamation des prix »' });
  return steps;
}
function podiumData() {
  const s = settings();
  let snap = null; try { snap = JSON.parse(S('podium_snapshot') || 'null'); } catch {}
  if (!snap) return null;
  const steps = buildSteps(snap.rows, s.podium_count, awards(), s.live_scores);
  return { steps, step: Math.min(s.podium_step, steps.length - 1), count: s.podium_count, at: snap.at, finalists: finalists(snap.rows).map((r) => ({ id: r.id, name: r.name, category: r.category })) };
}
// Pour l'écran live : uniquement l'étape en cours, sans les noms pas encore révélés
function liveStep(steps, i) {
  const c = steps[i]; if (!c) return null;
  const x = { ...c }; delete x.label; delete x.need;
  if (c.t === 'pod') x.rows = c.rows.map((r, j) => (j + 1 >= c.n - c.k + 1 ? r : { hidden: true }));
  return x;
}

const qChoirs = db.prepare('select id,name,description,photo_path,thumb_path,video_path,youtube_url,position,category from choirs order by position,id');
const qChoir = db.prepare('select * from choirs where id=?');

// Résultats mis en cache, invalidés à chaque changement
let resultsCache = null;
function results() {
  if (resultsCache) return resultsCache;
  const rows = db.prepare(`select c.id,c.name,c.thumb_path as thumb,coalesce(sum(v.n),0) as votes
    from choirs c left join online_votes v on v.choir_id=c.id
    group by c.id order by votes desc, c.position, c.id`).all();
  const total = rows.reduce((s, r) => s + r.votes, 0);
  return (resultsCache = { total, rows: rows.map((r) => ({ ...r, pct: total ? Math.round((r.votes * 1000) / total) / 10 : 0 })) });
}

// ---------------------------------------------------------------- Temps réel (SSE)
const liveClients = new Set();
let pending = null;
function livePayload() {
  const s = settings();
  return { ...results(), mode: s.live_mode, enabled: s.live_enabled, title: s.title, votes_open: s.votes_open,
    podium: s.live_mode === 'podium' ? (() => { const p = podiumData(); return p && { at: p.at, step: p.step, cur: liveStep(p.steps, p.step) }; })() : null, social: { facebook: !!s.facebook_url, tiktok: !!s.tiktok_url } };
}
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
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin', 'X-Frame-Options': 'SAMEORIGIN', ...(['sim', 'sandbox'].includes(Pay.MODE) && { 'X-Robots-Tag': 'noindex' }) });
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
app.get(['/', '/chorale/:id', '/merci', '/resultats', '/paiement/:ref'], sendIndex);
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
  if (S('vote_mode') === 'paid') return false;   // votes payants : achats sans limite
  const t = cookies(req).vt;
  return !!(t && db.prepare('select 1 from votes where voter_token=? and cancelled=0').get(t));
}
// Palmarès public : uniquement les lauréats proclamés, sans aucune note
function palmaresPublic() {
  let snap = null; try { snap = JSON.parse(S('podium_snapshot') || 'null'); } catch {}
  if (!snap) return null;
  const aw = awards(), out = [];
  for (const k of ['annee', 'classique', 'langue', 'revelation', 'choregraphie', 'maitre']) {
    const p = PRIZES.find((x) => x.key === k), id = p.type === 'cat' ? snap.rows.find((r) => r.category === p.cat)?.id : aw[k]?.choir_id, c = id && qChoir.get(id);
    if (c) out.push({ key: k, title: p.title, choir_id: c.id, name: c.name, person: (p.person && aw[k].person) || null, thumb: c.thumb_path, photo: k === 'annee' ? c.photo_path : undefined });
  }
  return out.length ? out : null;
}
function publicState(req) {
  const s = settings(), pay = Pay.publicInfo();
  if (s.vote_mode === 'paid' && !pay) s.votes_open = false;   // prestataire absent : surtout pas de retour au vote gratuit
  return { pay, palmares: s.palmares_public && !s.votes_open ? palmaresPublic() : null, title: s.title, subtitle: s.subtitle, votes_open: s.votes_open, results_visible: s.results_visible, turnstile: TURNSTILE_SITEKEY || null, voted: hasVoted(req),
    social: { facebook: s.facebook_url || null, tiktok: s.tiktok_url || null } };
}
// Jeton de vote délivré à l'ouverture d'une page, utilisable une seule fois (bloque les votes envoyés en boucle par un programme)
const usedNonces = new Map();
setInterval(() => { const lim = Date.now() - 6 * 3600e3; for (const [k, t] of usedNonces) if (t < lim) usedNonces.delete(k); }, 600000).unref();
function issueNonce(req, res) {
  const v = verify(cookies(req).vn), t = v && v.startsWith('vn:') ? +v.split(':')[1] : 0;
  if (t && Date.now() - t < 5 * 3600e3 && !usedNonces.has(v)) return;   // jeton encore valable
  setCookie(res, 'vn', sign(`vn:${Date.now()}:${crypto.randomBytes(6).toString('hex')}`), 6 * 3600);
}
function checkNonce(req) {
  const v = verify(cookies(req).vn);
  if (!v || !v.startsWith('vn:') || usedNonces.has(v)) return null;
  const age = Date.now() - +v.split(':')[1];
  return age >= 1500 && age < 6 * 3600e3 ? v : null;
}
app.get('/api/state', (req, res) => { issueNonce(req, res); res.set('Cache-Control', 'no-store').json(publicState(req)); });
app.get('/api/choirs', (req, res) => { issueNonce(req, res); const s = settings(); res.set('Cache-Control', 'no-store').json({ ...publicState(req), choirs: qChoirs.all().map((c) => publicChoir(c, s)) }); });
app.get('/api/choirs/:id', (req, res) => {
  const c = qChoir.get(+req.params.id);
  if (!c) return res.status(404).json({ error: 'Cette chorale est introuvable.' });
  issueNonce(req, res);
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
    return { code: 409, reason: 'fingerprint', error: 'Vous avez déjà voté, merci !' };
  // Téléphone semblable sur une AUTRE connexion : ce peut être une autre personne (iPhone identiques). Pause d'1 h pour la même chorale seulement.
  if (s.device_once && fp && db.prepare("select 1 from votes where cancelled=0 and fingerprint_hash=? and choir_id=? and created_at > datetime('now','-1 hour')").get(fp, cid))
    return { code: 429, reason: 'device', error: 'Votre vote n\'a pas pu être enregistré pour le moment. Merci de réessayer plus tard.' };
  if (s.fp_rate_max && fp && db.prepare("select count(*) n from votes where cancelled=0 and fingerprint_hash=? and created_at > datetime('now','-30 minutes')").get(fp).n >= s.fp_rate_max)
    return { code: 429, reason: 'fp_rate', error: 'Votre vote n\'a pas pu être enregistré pour le moment. Merci de réessayer plus tard.' };
  if (db.prepare('select count(*) n from votes where cancelled=0 and ip_hash=?').get(ip).n >= s.ip_limit)
    return { code: 403, reason: 'ip', error: 'Votre vote n\'a pas pu être enregistré.' };
  db.prepare('insert into votes(choir_id,voter_token,fingerprint_hash,ip_hash) values(?,?,?,?)').run(cid, token, fp, ip);
  return { ok: true };
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

app.post('/api/vote', async (req, res) => {
  const ipRaw = clientIp(req), ip = hash('ip:' + ipRaw);
  if (rateLimited('vote:' + ip, 3000)) return res.status(429).json({ error: 'Patientez quelques secondes avant de réessayer.' });
  const s = settings();
  if (!s.votes_open || s.vote_mode === 'paid') return res.status(403).json({ error: 'Les votes sont fermés pour le moment.' });
  const cid = +req.body.choir_id;
  if (!qChoir.get(cid)) return res.status(400).json({ error: 'Cette chorale est introuvable.' });
  const nonce = checkNonce(req);
  if (!nonce) { qBlock.run('nonce', ip); return res.status(403).json({ error: 'Votre page a expiré. Rechargez la page puis votez à nouveau.', reload: true }); }
  if (!(await turnstileOk(req.body.turnstile, ipRaw))) { qBlock.run('captcha', ip); return res.status(403).json({ error: 'La vérification anti-robot a échoué. Rechargez la page et réessayez.' }); }
  const c = cookies(req).vt, ls = String(req.body.lt || '');
  const token = UUID.test(c || '') ? c : UUID.test(ls) ? ls : crypto.randomUUID();
  const fpRaw = String(req.body.fp || '').slice(0, 128);
  if (!/^[0-9a-f]{2,64}$/.test(fpRaw)) { qBlock.run('fingerprint_invalid', ip); return res.status(403).json({ error: 'Votre navigateur n\'a pas pu être vérifié. Rechargez la page et réessayez.', reload: true }); }
  const fp = fpRaw ? hash('fp:' + fpRaw) : null;
  const r = castVote(cid, token, fp, ip, s);
  if (!r.ok) { qBlock.run(r.reason, ip); if (r.reason !== 'ip') setCookie(res, 'vt', token, 31536000); return res.status(r.code).json({ error: r.error, already: r.code === 409 }); }
  usedNonces.set(nonce, Date.now());
  setCookie(res, 'vt', token, 31536000);
  res.json({ ok: true, token });
  changed();
});

// ---------------------------------------------------------------- Votes payants
Pay.routesPublic(app, {
  readLimit: (req) => rateLimited('payr:' + clientIp(req), 60000, 600),
  async canOrder(req, res) {
    const ipRaw = clientIp(req), ip = hash('ip:' + ipRaw), no = (code, error, x) => { res.status(code).json({ error, ...x }); return null; };
    if (!Pay.enabled() || !settings().votes_open) return no(403, 'Les votes sont fermés pour le moment.');
    const choir = qChoir.get(+req.body.choir_id);
    if (!choir) return no(400, 'Cette chorale est introuvable.');
    const nonce = checkNonce(req);
    if (!nonce) return no(403, 'Votre page a expiré. Rechargez la page et réessayez.', { reload: true });
    // Beaucoup de téléphones partagent la même adresse chez MTN et Orange : limite large par connexion, serrée par navigateur
    if (rateLimited('pay:' + ip, 60000, 60) || rateLimited('payn:' + nonce, 60000, 6)) return no(429, 'Trop de demandes. Patientez une minute avant de réessayer.');
    if (!(await turnstileOk(req.body.turnstile, ipRaw))) return no(403, 'La vérification anti-robot a échoué. Rechargez la page et réessayez.');
    return { choir, ip };
  },
});

// ---------------------------------------------------------------- QR code
app.get('/qr.svg', async (req, res) => {
  const s = settings(), target = { facebook: s.facebook_url, tiktok: s.tiktok_url }[req.query.for] || PUBLIC_URL;
  const svg = await QRCode.toString(target, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: req.query.light ? '#ffffff' : '#14213d', light: '#0000' } });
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
  const lastHour = db.prepare("select coalesce(sum(n),0) n from online_votes where created_at > datetime('now','-1 hour')").get().n;
  const voters = db.prepare('select count(distinct ip_hash) n from online_votes').get().n;
  const timeline = db.prepare(`select strftime('%Y-%m-%d %H:', created_at) || printf('%02d', (cast(strftime('%M', created_at) as integer)/15)*15) as t, sum(n) n
    from online_votes where created_at > datetime('now','-24 hours') group by t order by t`).all();
  res.json({
    settings: s, total: r.total, cancelled, blocked, lastHour, voters, timeline,
    live_url: `${PUBLIC_URL}/live?k=${LIVE_KEY}`, public_url: PUBLIC_URL, turnstile: !!TURNSTILE_SECRET,
    choirs: choirs.map((c) => ({ ...c, votes: stat[c.id]?.votes || 0, pct: stat[c.id]?.pct || 0 })),
  });
});

app.post('/api/admin/settings', (req, res) => {
  const b = req.body, allowed = {
    votes_open: (v) => (v ? '1' : '0'), results_visible: (v) => (v ? '1' : '0'), live_enabled: (v) => (v ? '1' : '0'), fp_block: (v) => (v ? '1' : '0'), palmares_public: (v) => (v ? '1' : '0'),
    live_mode: (v) => (['ranking', 'suspense', 'podium'].includes(v) ? v : null),
    video_source: (v) => (['server', 'youtube'].includes(v) ? v : null),
    ip_limit: (v) => (Number.isInteger(+v) && +v >= 1 && +v <= 1000 ? String(+v) : null),
    title: (v) => String(v).trim().slice(0, 80) || null, subtitle: (v) => String(v).trim().slice(0, 200),
    fp_rate_max: (v) => (Number.isInteger(+v) && +v >= 0 && +v <= 100 ? String(+v) : null),
    w_jury: (v) => (+v >= 0 && +v <= 100 ? String(+v) : null), w_online: (v) => (+v >= 0 && +v <= 100 ? String(+v) : null), w_clergy: (v) => (+v >= 0 && +v <= 100 ? String(+v) : null),
    clergy_max: (v) => (+v > 0 && +v <= 1000 ? String(+v) : null), device_once: (v) => (v ? '1' : '0'),
    vote_mode: (v) => (v === 'free' || (v === 'paid' && Pay.configured) ? v : null), vote_price: Pay.validPrice,
    online_method: (v) => (['relative', 'share'].includes(v) ? v : null),
    facebook_url: (v) => (v === '' || /^https:\/\/[^\s]+$/.test(v) ? String(v).slice(0, 300) : null),
    tiktok_url: (v) => (v === '' || /^https:\/\/[^\s]+$/.test(v) ? String(v).slice(0, 300) : null),
  };
  const done = [], wasOpen = S('votes_open') === '1';
  if (b.vote_mode === 'paid' && !Pay.configured) return res.status(400).json({ error: 'Aucun prestataire de paiement n\'est configuré sur le serveur.' });
  if ('vote_price' in b && Pay.validPrice(b.vote_price) === null) return res.status(400).json({ error: 'Le prix d\'un vote doit être un nombre entier, 100 F au minimum.' });
  for (const k in allowed) if (k in b) { const v = allowed[k](b[k]); if (v !== null) { qSetSetting.run(k, v); done.push(`${k}=${v}`); } }
  if (wasOpen && S('votes_open') !== '1') qSetSetting.run('votes_closed_at', String(Date.now()));
  if (b.live_mode === 'podium' && !S('podium_snapshot')) freezePodium();
  if (done.length) logAction('Réglage', done.join(', '));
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
  const info = db.prepare(`insert into choirs(name,description,photo_path,thumb_path,video_path,youtube_url,category,position)
    values(?,?,?,?,?,?,?,(select coalesce(max(position),0)+1 from choirs))`)
    .run(name, String(req.body.description || '').slice(0, 4000), p.photo_path || null, p.thumb_path || null, v, String(req.body.youtube_url || '').trim() || null,
      CATS[req.body.category] ? req.body.category : CLASSIQUES.test(name) ? 'classique' : 'langue');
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
  db.prepare('update choirs set name=?,description=?,photo_path=?,thumb_path=?,video_path=?,youtube_url=?,category=? where id=?')
    .run(name, String(req.body.description ?? c.description).slice(0, 4000), photo_path, thumb_path, video_path, String(req.body.youtube_url ?? c.youtube_url ?? '').trim() || null,
      CATS[req.body.category] ? req.body.category : c.category, c.id);
  changed();
  res.json({ ok: true });
}));

app.delete('/api/admin/choirs/:id', (req, res) => {
  const c = qChoir.get(+req.params.id);
  if (!c) return res.status(404).json({ error: 'Chorale introuvable.' });
  if (!Pay.releaseChoir(c.id)) return res.status(409).json({ error: 'Cette chorale a reçu des paiements réels : elle ne peut plus être supprimée.' });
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
  const limit = Math.min(+req.query.limit || 300, 5000);
  const where = [], args = [];
  if (req.query.status === 'cancelled') where.push('v.cancelled=1');
  if (req.query.status === 'valid') where.push('v.cancelled=0');
  if (req.query.fp) { where.push('v.fingerprint_hash like ?'); args.push(String(req.query.fp).slice(0, 32) + '%'); }
  if (req.query.choir) { where.push('v.choir_id=?'); args.push(+req.query.choir); }
  const log = db.prepare(`select v.id, v.choir_id, c.name as choir, v.created_at, substr(v.ip_hash,1,8) as ip, substr(v.fingerprint_hash,1,8) as fp, v.cancelled
    from votes v join choirs c on c.id=v.choir_id ${where.length ? 'where ' + where.join(' and ') : ''} order by v.id desc limit ?`).all(...args, limit);
  const count = db.prepare(`select count(*) n from votes v ${where.length ? 'where ' + where.join(' and ') : ''}`).get(...args).n;
  const byIp = db.prepare(`select v.ip_hash as k, substr(v.ip_hash,1,8) as short, count(*) n, min(v.created_at) first, max(v.created_at) last,
      group_concat(distinct c.name) choirs from votes v join choirs c on c.id=v.choir_id where v.cancelled=0 group by v.ip_hash having n>=3 order by n desc limit 50`).all();
  // Même appareil : on signale surtout ceux qui changent de connexion à chaque vote pour une seule chorale (mode avion / VPN)
  const byFp = db.prepare(`select v.fingerprint_hash as k, substr(v.fingerprint_hash,1,8) as short, count(*) n, count(distinct v.ip_hash) ips, count(distinct v.choir_id) nch,
      min(v.created_at) first, max(v.created_at) last, group_concat(distinct c.name) choirs,
      (select c2.name from votes v2 join choirs c2 on c2.id=v2.choir_id where v2.fingerprint_hash=v.fingerprint_hash and v2.cancelled=0 group by v2.choir_id order by count(*) desc limit 1) main,
      (select count(*) from votes v2 where v2.fingerprint_hash=v.fingerprint_hash and v2.cancelled=0 group by v2.choir_id order by count(*) desc limit 1) main_n
      from votes v join choirs c on c.id=v.choir_id where v.cancelled=0 and v.fingerprint_hash is not null group by v.fingerprint_hash having n>=3 order by main_n desc, n desc limit 25`).all()
    .map((x) => { const span = (Date.parse(x.last + 'Z') - Date.parse(x.first + 'Z')) / 1000; return { ...x, rate: x.n > 1 ? Math.round(span / (x.n - 1)) : null, suspect: x.main_n >= 8 && x.main_n / x.n >= 0.8 && span / (x.n - 1) < 300 }; });
  const bursts = db.prepare(`select v.ip_hash as k, substr(v.ip_hash,1,8) as short, strftime('%Y-%m-%d %H:%M', v.created_at) as minute, count(*) n, group_concat(distinct c.name) choirs
      from votes v join choirs c on c.id=v.choir_id where v.cancelled=0 group by v.ip_hash, minute having n>=3 order by n desc limit 50`).all();
  const cancelledGroups = db.prepare(`select v.fingerprint_hash as k, substr(v.fingerprint_hash,1,8) as short, count(*) n, group_concat(distinct c.name) choirs,
      min(v.created_at) first, max(v.created_at) last,
      (select count(*) from votes v2 where v2.fingerprint_hash=v.fingerprint_hash and v2.cancelled=0) still_valid
      from votes v join choirs c on c.id=v.choir_id where v.cancelled=1 group by v.fingerprint_hash order by n desc limit 100`).all();
  const history = db.prepare('select action, detail, n, created_at from admin_log order by id desc limit 100').all();
  res.json({ log, count, byIp, byFp, bursts, cancelledGroups, history });
});
app.post('/api/admin/votes/cancel', (req, res) => {
  const { ids, ip, fp, restore, all_cancelled } = req.body, flag = restore ? 0 : 1;
  let n = 0;
  db.transaction(() => {
    if (Array.isArray(ids)) { const st = db.prepare('update votes set cancelled=? where id=? and cancelled<>?'); ids.slice(0, 5000).forEach((id) => (n += st.run(flag, +id, flag).changes)); }
    if (ip) n += db.prepare('update votes set cancelled=? where ip_hash=? and cancelled<>?').run(flag, String(ip), flag).changes;
    if (fp) n += db.prepare('update votes set cancelled=? where fingerprint_hash=? and cancelled<>?').run(flag, String(fp), flag).changes;
    if (all_cancelled && restore) n += db.prepare('update votes set cancelled=0 where cancelled=1').run().changes;
  })();
  logAction(restore ? 'Votes rétablis' : 'Votes annulés',
    ids ? `${ids.length > 5 ? ids.length + ' votes choisis' : 'votes n° ' + ids.join(', ')}` : ip ? 'connexion ' + String(ip).slice(0, 8) : fp ? 'appareil ' + String(fp).slice(0, 8) : 'tous les votes annulés', n);
  changed();
  res.json({ ok: true, n });
});
app.post('/api/admin/reset', (req, res) => {
  if (req.body.confirm !== 'EFFACER') return res.status(400).json({ error: 'Confirmation manquante.' });
  const n = db.prepare('select count(*) n from votes').get().n;
  db.exec('delete from votes; delete from blocked;');
  Pay.clearTests();   // les paiements réels ne sont jamais effacés
  logAction('Remise à zéro des votes', '', n);
  changed();
  res.json({ ok: true });
});
app.post('/api/admin/purge', (req, res) => {
  db.exec('update votes set ip_hash=null, fingerprint_hash=null, voter_token=null; update payments set ip_hash=null; delete from blocked;');
  logAction('Données techniques effacées');
  res.json({ ok: true });
});

// ---------------------------------------------------------------- Jury
const cleanName = (v) => String(v || '').trim().slice(0, 120);
app.get('/api/admin/jury', (req, res) => {
  res.json({
    jurors: db.prepare('select * from jurors order by position,id').all(),
    criteria: db.prepare('select * from criteria order by position,id').all(),
    choirs: db.prepare('select id,name,thumb_path as thumb,category from choirs order by position,id').all(),
    scores: db.prepare('select choir_id, juror_id, criterion_id, value from scores').all(),
    clergy: db.prepare('select choir_id, value from clergy_scores').all(), clergy_max: settings().clergy_max, cats: CATS,
  });
});
for (const [table, label] of [['jurors', 'Membre du jury'], ['criteria', 'Critère']]) {
  app.post(`/api/admin/${table}`, (req, res) => {
    const name = cleanName(req.body.name);
    if (!name) return res.status(400).json({ error: 'Le nom est obligatoire.' });
    const max = +req.body.max_points;
    if (table === 'criteria' && !(max > 0 && max <= 1000)) return res.status(400).json({ error: 'Le barème doit être un nombre positif (ex. 20).' });
    const info = table === 'criteria'
      ? db.prepare('insert into criteria(name,max_points,category,position) values(?,?,?,(select coalesce(max(position),0)+1 from criteria))').run(name, max, CATS[req.body.category] ? req.body.category : null)
      : db.prepare('insert into jurors(name,position) values(?,(select coalesce(max(position),0)+1 from jurors))').run(name);
    logAction(label + ' ajouté', name);
    res.json({ ok: true, id: info.lastInsertRowid });
  });
  app.put(`/api/admin/${table}/:id`, (req, res) => {
    const row = db.prepare(`select * from ${table} where id=?`).get(+req.params.id);
    if (!row) return res.status(404).json({ error: 'Introuvable.' });
    const name = cleanName(req.body.name) || row.name;
    if (table === 'criteria') {
      const max = req.body.max_points !== undefined ? +req.body.max_points : row.max_points;
      if (!(max > 0 && max <= 1000)) return res.status(400).json({ error: 'Barème invalide.' });
      const over = db.prepare('select count(*) n from scores where criterion_id=? and value>?').get(row.id, max).n;
      if (over) return res.status(400).json({ error: `${over} note(s) dépassent ce barème. Corrigez-les d'abord.` });
      db.prepare('update criteria set name=?, max_points=? where id=?').run(name, max, row.id);
    } else db.prepare('update jurors set name=? where id=?').run(name, row.id);
    logAction(label + ' modifié', `${row.name} → ${name}`);
    res.json({ ok: true });
  });
  app.delete(`/api/admin/${table}/:id`, (req, res) => {
    const row = db.prepare(`select * from ${table} where id=?`).get(+req.params.id);
    if (!row) return res.status(404).json({ error: 'Introuvable.' });
    const n = db.prepare(`select count(*) n from scores where ${table === 'criteria' ? 'criterion_id' : 'juror_id'}=?`).get(row.id).n;
    db.prepare(`delete from ${table} where id=?`).run(row.id);
    logAction(label + ' supprimé', row.name + (n ? ` (${n} note(s) supprimée(s))` : ''));
    res.json({ ok: true });
  });
}
// Effacer toutes les notes (après une simulation) : jury + clergé + podium figé. Les votes en ligne ne sont pas touchés.
app.post('/api/admin/notes/clear', (req, res) => {
  const n = db.transaction(() => {
    const a = db.prepare('delete from scores').run().changes, b = db.prepare('delete from clergy_scores').run().changes;
    qSetSetting.run('podium_snapshot', ''); qSetSetting.run('podium_step', '0');
    return a + b;
  })();
  logAction('Notes effacées', 'Toutes les notes du jury et du clergé (simulation)', n);
  res.json({ ok: true, n });
});
app.put('/api/admin/clergy', (req, res) => {
  const c = qChoir.get(+req.body.choir_id); if (!c) return res.status(400).json({ error: 'Chorale introuvable.' });
  if (req.body.value === '' || req.body.value === null) { db.prepare('delete from clergy_scores where choir_id=?').run(c.id); return res.json({ ok: true }); }
  const v = +String(req.body.value).replace(',', '.'), max = settings().clergy_max;
  if (!Number.isFinite(v) || v < 0 || v > max) return res.status(400).json({ error: `La note du clergé doit être entre 0 et ${max}.` });
  db.prepare(`insert into clergy_scores(choir_id,value) values(?,?) on conflict(choir_id) do update set value=excluded.value, updated_at=datetime('now')`).run(c.id, v);
  res.json({ ok: true });
});
app.put('/api/admin/choirs/:id/category', (req, res) => {
  if (!CATS[req.body.category]) return res.status(400).json({ error: 'Catégorie invalide.' });
  const c = qChoir.get(+req.params.id); if (!c) return res.status(404).json({ error: 'Chorale introuvable.' });
  db.prepare('update choirs set category=? where id=?').run(req.body.category, c.id);
  logAction('Catégorie modifiée', `${c.name} → ${CATS[req.body.category]}`);
  res.json({ ok: true });
});
app.put('/api/admin/scores', (req, res) => {
  const { choir_id, juror_id, criterion_id } = req.body;
  const crit = db.prepare('select * from criteria where id=?').get(+criterion_id);
  if (!crit || !qChoir.get(+choir_id) || !db.prepare('select 1 from jurors where id=?').get(+juror_id)) return res.status(400).json({ error: 'Données invalides.' });
  if (req.body.value === '' || req.body.value === null) {
    db.prepare('delete from scores where choir_id=? and juror_id=? and criterion_id=?').run(+choir_id, +juror_id, +criterion_id);
    return res.json({ ok: true });
  }
  const v = +String(req.body.value).replace(',', '.');
  if (!Number.isFinite(v) || v < 0 || v > crit.max_points) return res.status(400).json({ error: `La note doit être entre 0 et ${crit.max_points}.` });
  db.prepare(`insert into scores(choir_id,juror_id,criterion_id,value) values(?,?,?,?)
    on conflict(choir_id,juror_id,criterion_id) do update set value=excluded.value, updated_at=datetime('now')`).run(+choir_id, +juror_id, +criterion_id, v);
  res.json({ ok: true });
});

// ---------------------------------------------------------------- Résultats finaux & podium
// Chorales dont la note finale n'est plus celle qui a été proclamée
function ecartsProclames(f) {
  let snap = null; try { snap = JSON.parse(S('podium_snapshot') || 'null'); } catch {}
  return snap ? f.rows.filter((r) => { const o = snap.rows.find((x) => x.id === r.id); return !o || o.final !== r.final; }).map((r) => r.name) : [];
}
app.get('/api/admin/final', (req, res) => res.json({ ...finalResults(), ecarts: ecartsProclames(finalResults()), podium: podiumData(), live_mode: settings().live_mode, awards: awards(), prizes: PRIZES, live_scores: settings().live_scores }));
app.get('/api/admin/evolution', (req, res) => {
  const rows = db.prepare(`select choir_id, strftime('%Y-%m-%d %H:00', created_at) h, sum(n) n from online_votes group by choir_id, h order by h`).all();
  res.json({ choirs: qChoirs.all().map((c) => ({ id: c.id, name: c.name })), rows });
});
function freezePodium() {
  const f = finalResults();
  qSetSetting.run('podium_snapshot', JSON.stringify({ at: new Date().toISOString(), rows: f.rows, weights: f.weights }));
  qSetSetting.run('podium_step', '0');
  logAction('Classement final figé pour la proclamation', Object.entries(CATS).map(([c, l]) => `${l} : ${f.rows.filter((r) => r.category === c).slice(0, 3).map((r) => r.name).join(', ')}`).join(' · '));
}
app.post('/api/admin/podium', (req, res) => {
  const b = req.body;
  if (b.count !== undefined) { const c = Math.max(1, Math.min(3, +b.count || 3)); qSetSetting.run('podium_count', String(c)); qSetSetting.run('podium_step', '0'); }
  if (b.scores !== undefined) qSetSetting.run('live_scores', b.scores ? '1' : '0');
  if (b.freeze) freezePodium();
  if (b.clear) { qSetSetting.run('podium_snapshot', ''); qSetSetting.run('podium_step', '0'); logAction('Proclamation réinitialisée'); }
  if (b.step !== undefined) {
    if (!S('podium_snapshot')) freezePodium();
    const p = podiumData(), to = Math.max(0, Math.min(p.steps.length - 1, +b.step || 0));
    if (p.steps[to].need) return res.status(400).json({ error: "Choisissez d'abord la chorale de l'année (décision du jury et du clergé), puis enregistrez." });
    qSetSetting.run('podium_step', String(to));
  }
  if (b.show) qSetSetting.run('live_mode', 'podium');
  changed();
  res.json({ ok: true, podium: podiumData(), live_mode: settings().live_mode });
});
app.post('/api/admin/awards', (req, res) => {
  const b = req.body || {}, out = {}, names = [];
  for (const p of PRIZES.filter((x) => x.type === 'single' || x.type === 'duel')) {
    const v = b[p.key]; if (!v || !v.choir_id) continue;
    const c = qChoir.get(+v.choir_id); if (!c) return res.status(400).json({ error: `${p.title} : chorale introuvable.` });
    if (p.type === 'duel') {
      let snap = null; try { snap = JSON.parse(S('podium_snapshot') || 'null'); } catch {}
      const fin = finalists(snap ? snap.rows : finalResults().rows).map((r) => r.id);
      if (!fin.includes(c.id)) return res.status(400).json({ error: "La chorale de l'année doit être l'une des 2 lauréates de catégorie." });
    }
    out[p.key] = { choir_id: c.id, ...(p.person ? { person: String(v.person || '').trim().slice(0, 120) } : {}) };
    names.push(`${p.title} : ${out[p.key].person ? out[p.key].person + ' – ' : ''}${c.name}`);
  }
  qSetSetting.run('awards', JSON.stringify(out));
  logAction('Prix enregistrés', names.join(' · ') || 'aucun');
  changed();
  res.json({ ok: true, awards: out, podium: podiumData() });
});
// Aperçu de l'écran live pour les organisateurs (rien n'est diffusé)
app.get('/api/admin/preview', (req, res) => {
  const s = settings(), p = podiumData();
  const steps = p ? p.steps : buildSteps(finalResults().rows, s.podium_count, awards(), s.live_scores);
  res.json({ ...results(), mode: 'preview', enabled: true, title: s.title, votes_open: s.votes_open, social: { facebook: !!s.facebook_url, tiktok: !!s.tiktok_url },
    podium: { at: p ? p.at : 'apercu', steps: steps.map((x, i) => liveStep(steps, i)), labels: steps.map((x) => x.label), frozen: !!p } });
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
Pay.routesAdmin(app, csv);
const frn = (x) => (x === null || x === undefined ? '' : String(x).replace('.', ','));
app.get('/api/admin/final.csv', (req, res) => {
  const f = finalResults(), w = f.weights;
  res.set('Content-Disposition', 'attachment; filename="augustiniades-classement-final.csv"').type('text/csv')
    .send(csv([[`Classement final – prestation (jury) ${w.jury} % + vote en ligne ${w.online} % (part des votes totaux) + note du clergé ${w.clergy} %`], [],
      ['Rang', 'Catégorie', 'Rang catégorie', 'Chorale', 'Moyenne jury', 'Barème', `Prestation /${w.jury}`, 'Votes', '% des votes', `Vote en ligne /${w.online}`, `Note clergé /${f.clergy_max}`, `Clergé /${w.clergy}`, 'Note finale /100'],
      ...f.rows.map((r) => [r.rank, CATS[r.category], r.cat_rank, r.name, frn(r.jury_avg), r.jury_max, frn(r.pts_jury), r.votes, frn(r.pct), frn(r.pts_online), frn(r.clergy_raw), frn(r.pts_clergy), frn(r.final)])]));
});
// Rapports PDF (réservés à l'admin)
function donneesRapport() {
  const f = finalResults(), aw = awards(), choirs = qChoirs.all().map((c) => ({ id: c.id, name: c.name, category: c.category || 'langue', photo: c.photo_path || c.thumb_path }));
  const sc = {}; let notes = 0; for (const x of db.prepare('select * from scores').all()) { sc[`${x.choir_id}:${x.juror_id}:${x.criterion_id}`] = x.value; notes++; }
  const prix = [];
  for (const p of PRIZES) {
    const id = p.type === 'cat' ? f.rows.find((r) => r.category === p.cat)?.id : aw[p.key]?.choir_id, c = choirs.find((x) => x.id === id);
    if (c) prix.push({ key: p.key, title: p.title, choir_id: c.id, name: c.name, person: (p.person && aw[p.key].person) || '' });
  }
  const b = db.prepare("select min(datetime(created_at,'+1 hour')) a, max(datetime(created_at,'+1 hour')) z from online_votes").get();
  const jour = (t) => (t ? `${t.slice(8, 10)}/${t.slice(5, 7)}/${t.slice(0, 4)}` : '–');
  return { final: f, choirs, jurors: db.prepare('select * from jurors order by position,id').all(), criteria: db.prepare('select * from criteria order by position,id').all(), sc, prix, stats: { notes, debut: jour(b.a), fin: jour(b.z) }, uploads: UPLOADS };
}
const nomFichier = (s) => String(s).replace(/œ/g, 'oe').replace(/Œ/g, 'Oe').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '');
const pdfRoute = (fn) => async (req, res) => {
  try {
    const D = donneesRapport(), out = await fn(D, req); if (!out) return res.status(404).json({ error: 'Document introuvable.' });
    res.set({ 'Content-Type': 'application/pdf', 'Cache-Control': 'no-store', 'Content-Disposition': `${req.query.voir ? 'inline' : 'attachment'}; filename="${nomFichier(out[0])}.pdf"` });
    out[1].pipe(res);
  } catch (e) { console.error('PDF', e); if (!res.headersSent) res.status(500).json({ error: 'Le PDF n\'a pas pu être créé.' }); else res.destroy(); }
};
const trouve = (l, id) => l.find((x) => x.id === +id);
app.get('/api/admin/rapport/general.pdf', pdfRoute(async (D) => ['Augustiniades-2026-Rapport-officiel', await rapport.rapportGeneral(D)]));
app.get('/api/admin/rapport/chorale/:id.pdf', pdfRoute(async (D, q) => { const c = trouve(D.choirs, q.params.id); return c && [`Augustiniades-2026-Notation-${c.name}`, await rapport.rapportChorale(D, c)]; }));
app.get('/api/admin/rapport/jury/:id.pdf', pdfRoute(async (D, q) => { const j = trouve(D.jurors, q.params.id); return j && [`Augustiniades-2026-Releve-jury-${j.name}`, await rapport.releveJure(D, j)]; }));
app.get('/api/admin/rapport/chorale/:id/jury/:jid.pdf', pdfRoute(async (D, q) => { const c = trouve(D.choirs, q.params.id), j = trouve(D.jurors, q.params.jid); return c && j && [`Augustiniades-2026-${c.name}-${j.name}`, await rapport.ficheJure(D, c, j)]; }));
app.get('/api/admin/jury.csv', (req, res) => {
  const jurors = db.prepare('select * from jurors order by position,id').all(), criteria = db.prepare('select * from criteria order by position,id').all();
  const sc = {}; for (const x of db.prepare('select * from scores').all()) sc[`${x.choir_id}:${x.juror_id}:${x.criterion_id}`] = x.value;
  const clergy = Object.fromEntries(db.prepare('select choir_id, value from clergy_scores').all().map((x) => [x.choir_id, x.value]));
  const out = [];
  for (const cat of Object.keys(CATS)) {
    const crit = criteria.filter((k) => !k.category || k.category === cat), maxTotal = crit.reduce((a, c) => a + c.max_points, 0);
    out.push([`Catégorie ${CATS[cat]}`], ['Chorale', 'Membre du jury', ...crit.map((c) => `${c.name} (/${frn(c.max_points)})`), `Total (/${frn(maxTotal)})`]);
    for (const c of db.prepare('select * from choirs where category=? order by position,id').all(cat)) {
      const tots = [];
      for (const j of jurors) {
        const vals = crit.map((k) => sc[`${c.id}:${j.id}:${k.id}`]);
        const tot = vals.every((v) => v !== undefined) && crit.length ? vals.reduce((a, v) => a + v, 0) : null;
        if (tot !== null) tots.push(tot);
        out.push([c.name, j.name, ...vals.map(frn), frn(tot)]);
      }
      out.push([c.name, 'MOYENNE DU JURY', ...crit.map(() => ''), tots.length ? frn(r2(tots.reduce((a, x) => a + x, 0) / tots.length)) : '']);
      out.push([c.name, `Note du clergé (/${S('clergy_max')})`, ...crit.map(() => ''), frn(clergy[c.id])], []);
    }
    out.push([]);
  }
  res.set('Content-Disposition', 'attachment; filename="augustiniades-notes-jury.csv"').type('text/csv').send(csv(out));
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
