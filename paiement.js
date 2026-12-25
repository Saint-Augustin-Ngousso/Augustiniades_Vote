'use strict';
/* Votes payants : packs, paiements, prestataires.
 * Règles de sécurité :
 *  1. le montant et le nombre de votes sont calculés ici, jamais reçus du navigateur ;
 *  2. un avis de paiement (webhook) ou un retour de page ne crédite rien : il déclenche seulement une vérification chez le prestataire ;
 *  3. un paiement n'est crédité qu'une fois, si le montant, la devise et la référence correspondent ;
 *  4. les paiements d'essai (simulation, sandbox) ne comptent jamais avec les vrais (colonne mode).
 */
const crypto = require('crypto');

const MIN_AMOUNT = 100, MAX_AMOUNT = 500000;
const GRACE_MIN = 15;            // un paiement commencé avant la clôture compte s'il est confirmé dans les 15 min
const CANCEL_AFTER_H = 2, GIVE_UP_H = 48;

const sameKey = (a, b) => {
  const h = (x) => crypto.createHash('sha256').update(String(x || '')).digest();
  return !!a && !!b && crypto.timingSafeEqual(h(a), h(b));
};

// ---------------------------------------------------------------- Prestataires
// create({ref, amount, description, returnUrl}) -> { id, url }
// verify(paiement) -> { status: paid|pending|failed|cancelled|refunded, amount, currency, ref, tx, method, fee }
function simulation({ db, publicUrl }) {
  return {
    name: 'sim', label: 'Simulation', mode: 'sim',
    async create({ ref }) { return { id: 'SIM-' + ref, url: `${publicUrl}/simulation/${ref}` }; },
    async verify(p) {
      const st = db.prepare('select sim_state from payments where id=?').get(p.id)?.sim_state;
      return { status: st || 'pending', amount: p.amount, currency: 'XAF', ref: p.ref, tx: st === 'paid' ? 'SIMTX-' + p.id : null, method: 'Simulation', fee: st === 'paid' ? Math.ceil(p.amount * 0.03) : 0 };
    },
    async cancel(p) { db.prepare("update payments set sim_state='cancelled' where id=? and sim_state is null").run(p.id); },
    webhook: () => null,
  };
}

// Documentation : https://documenter.getpostman.com/view/2391374/T1LV8PVA (CamPay). Paiement par lien : page de paiement CamPay.
function campay(env) {
  const { CAMPAY_TOKEN: token, CAMPAY_WEBHOOK_KEY: hookKey } = env;
  const live = env.PAY_MODE === 'live';
  if (!token || !hookKey) throw new Error('CAMPAY_TOKEN et CAMPAY_WEBHOOK_KEY sont obligatoires.');
  // C'est l'adresse appelée qui décide si l'argent est réel (demo.campay.net = essai)
  const base = env.CAMPAY_BASE_URL && !live ? env.CAMPAY_BASE_URL : live ? 'https://www.campay.net/api' : 'https://demo.campay.net/api';
  async function call(method, path, body) {
    const r = await fetch(base + path, { method, headers: { Authorization: 'Token ' + token, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(12000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(`CamPay ${r.status} ${String(j.error_code || j.code || '').slice(0, 40)} ${String(j.message || j.detail || '').slice(0, 120)}`), { status: r.status });
    return j;
  }
  // CamPay attend un UUID4 comme référence : il est tiré de la nôtre, toujours le même
  const uuid = (ref) => { const h = crypto.createHash('sha256').update('campay:' + ref).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`; };
  const STATUS = { SUCCESSFUL: 'paid', FAILED: 'failed', PENDING: 'pending' };
  return {
    name: 'campay', label: 'CamPay', mode: live ? 'live' : 'sandbox',
    maxAmount: live || env.CAMPAY_BASE_URL ? null : 100,   // demo.campay.net refuse plus de 100 F par paiement
    async create({ ref, amount, description, returnUrl }) {
      const d = await call('POST', '/get_payment_link/', {
        amount: String(amount), currency: 'XAF', description, external_reference: uuid(ref),
        redirect_url: returnUrl, failure_redirect_url: returnUrl, payment_options: 'MOMO', payer_can_pay_more: 'no',
      });
      if (!d.reference || !/^https:\/\//.test(d.link || '')) throw new Error('CamPay : réponse incomplète');
      return { id: String(d.reference), url: d.link };
    },
    async verify(p) {
      let t;
      try { t = await call('GET', `/transaction/${encodeURIComponent(p.provider_ref)}/`); }
      catch (e) { if ([400, 404].includes(e.status)) return { status: 'pending' }; throw e; }   // le votant n'a pas encore payé sur la page
      if (String(t.reference) !== p.provider_ref) throw new Error('CamPay : autre paiement reçu');
      // en essai, CamPay renvoie un montant de 0
      const amount = !live && +t.amount === 0 ? p.amount : +t.amount;
      return {
        status: STATUS[t.status] || 'pending', amount, currency: t.currency, ref: t.external_reference === uuid(p.ref) ? p.ref : 'autre',
        tx: t.code || null, method: { MTN: 'MTN MoMo', ORANGE: 'Orange Money' }[String(t.operator || '').toUpperCase()] || t.operator || null,
        fee: +t.app_amount > 0 ? Math.max(0, amount - +t.app_amount) : 0,
      };
    },
    async cancel() {},   // CamPay n'annule pas un lien : il expire de notre côté après 48 h
    // L'avis porte un jeton JWT (HS256) signé avec la clé webhook de l'application
    webhook(req) {
      const d = { ...req.query, ...req.body }, [h, b, sig] = String(d.signature || '').split('.');
      if (!h || !b || !sig) return null;
      try {
        if (JSON.parse(Buffer.from(h, 'base64url')).alg !== 'HS256') return null;
        const exp = JSON.parse(Buffer.from(b, 'base64url')).exp;
        if (exp && exp * 1000 < Date.now()) return null;
      } catch { return null; }
      const good = crypto.createHmac('sha256', hookKey).update(`${h}.${b}`).digest('base64url');
      return sameKey(sig, good) && typeof d.reference === 'string' ? d.reference : null;
    },
  };
}

// ---------------------------------------------------------------- Module
module.exports = function paiement({ db, env, publicUrl, S, setSetting, logAction, changed }) {
  db.exec(`
  create table if not exists packs(
    id integer primary key autoincrement, name text not null, votes integer not null check(votes>0), price integer not null check(price>0),
    active integer not null default 1, position integer default 0, created_at text default (datetime('now'))
  );
  create table if not exists payments(
    id integer primary key autoincrement,
    ref text not null unique, choir_id integer not null references choirs(id),
    pack_name text, votes integer not null check(votes>0), amount integer not null check(amount>0),
    status text not null default 'pending',            -- pending, paid, failed, cancelled, expired, review, refunded
    mode text not null, provider text not null, provider_ref text, provider_tx text, method text, fee integer default 0, note text,
    ip_hash text, sim_state text, checks integer default 0, next_check text,
    created_at text default (datetime('now')), paid_at text, updated_at text default (datetime('now'))
  );
  create unique index if not exists payments_pref on payments(provider, provider_ref);
  create unique index if not exists payments_tx on payments(provider, mode, provider_tx) where provider_tx is not null;
  create index if not exists payments_count on payments(mode, status, choir_id);
  `);
  if (S('packs_seeded') !== '1') {
    const ins = db.prepare('insert into packs(name,votes,price,position) values(?,?,?,?)');
    if (!db.prepare('select count(*) n from packs').get().n) [5, 10, 25, 50].forEach((v, i) => ins.run(`${v} votes`, v, v * 100, i + 1));
    setSetting('packs_seeded', '1');
  }

  let P = null;
  if (env.PAY_PROVIDER === 'sim') P = simulation({ db, publicUrl });
  else if (env.PAY_PROVIDER === 'campay') P = campay(env);
  else if (env.PAY_PROVIDER) throw new Error('PAY_PROVIDER inconnu : ' + env.PAY_PROVIDER);
  if (P?.mode === 'live' && !publicUrl.startsWith('https://')) throw new Error('Les paiements réels exigent une adresse https.');
  const MODE = P ? P.mode : 'none';

  // Tous les votes en ligne qui comptent : votes gratuits valides + votes payés (jamais les essais avec les vrais)
  db.exec(`create temp view online_votes as
    select choir_id, created_at, ip_hash, 1 as n from votes where cancelled=0
    union all select choir_id, paid_at, ip_hash, votes from payments where status='paid' and mode='${MODE}'`);

  const price = () => +S('vote_price') || 100;
  const cap = () => Math.min(MAX_AMOUNT, P?.maxAmount || MAX_AMOUNT);
  const maxQty = () => Math.max(1, Math.floor(cap() / price()));
  const enabled = () => !!P && S('vote_mode') === 'paid';
  const byRef = db.prepare('select * from payments where ref=?'), byId = db.prepare('select * from payments where id=?');
  const activePacks = () => db.prepare('select id,name,votes,price from packs where active=1 order by position,id').all();

  // Commande : seuls un pack existant ou une quantité entière sont acceptés
  function order(b) {
    if (b.pack_id !== undefined && b.pack_id !== null) {
      const k = db.prepare('select * from packs where id=? and active=1').get(Number(b.pack_id) || 0);
      if (k && k.price > cap()) return { error: `Mode test : ${cap()} F au maximum par paiement. Choisissez « Autre nombre ».` };
      return k ? { votes: k.votes, amount: k.price, pack: k.name } : { error: 'Ce pack n\'est plus disponible. Rechargez la page.' };
    }
    const q = b.qty;
    if (!Number.isInteger(q) || q < 1 || q > maxQty()) return { error: `Choisissez un nombre de votes entre 1 et ${maxQty()}.` };
    if (q * price() > cap()) return { error: `Mode test : ${cap()} F au maximum par paiement.` };
    if (q * price() < MIN_AMOUNT) return { error: `Le montant minimum est de ${MIN_AMOUNT} F.` };
    return { votes: q, amount: q * price(), pack: null };
  }

  async function start(choir, o, ip) {
    const ref = 'AUG' + crypto.randomBytes(14).toString('hex').toUpperCase();
    const id = db.prepare("insert into payments(ref,choir_id,pack_name,votes,amount,mode,provider,ip_hash,next_check) values(?,?,?,?,?,?,?,?,datetime('now','+30 seconds'))")
      .run(ref, choir.id, o.pack, o.votes, o.amount, MODE, P.name, ip).lastInsertRowid;
    try {
      const r = await P.create({ ref, amount: o.amount, description: `${o.votes} vote${o.votes > 1 ? 's' : ''} pour ${choir.name}`.slice(0, 200), returnUrl: `${publicUrl}/paiement/${ref}` });
      db.prepare('update payments set provider_ref=? where id=?').run(r.id, id);
      return { ref, url: r.url };
    } catch (e) {
      console.error('Paiement, création :', e.message);
      db.prepare("update payments set status='failed', note='Création refusée par le prestataire', updated_at=datetime('now') where id=?").run(id);
      return null;
    }
  }

  // Seul endroit où des votes payés sont crédités
  const settle = db.transaction((id, v) => {
    const p = byId.get(id);
    const set = (status, note = null) => {
      if (p.status === status) return false;
      db.prepare(`update payments set status=?, note=?, updated_at=datetime('now') where id=?`).run(status, note, id);
      return true;
    };
    if (v.status === 'paid') {
      if (['paid', 'review', 'refunded'].includes(p.status)) return false;       // déjà traité : jamais deux fois
      const bad = v.amount !== p.amount ? `Montant reçu ${v.amount} au lieu de ${p.amount}` : v.currency !== 'XAF' ? `Devise ${v.currency}` : v.ref !== p.ref ? 'Référence différente'
        : v.tx && db.prepare('select 1 from payments where provider=? and mode=? and provider_tx=? and id<>?').get(p.provider, p.mode, v.tx, id) ? 'Transaction déjà utilisée' : null;
      const closed = S('votes_open') !== '1' && Date.now() - (+S('votes_closed_at') || 0) > GRACE_MIN * 60000 ? 'Paiement confirmé après la clôture des votes' : null;
      db.prepare("update payments set status=?, note=?, provider_tx=?, method=?, fee=?, paid_at=datetime('now'), updated_at=datetime('now') where id=?")
        .run(bad || closed ? 'review' : 'paid', bad || closed, bad === 'Transaction déjà utilisée' ? null : v.tx, v.method, Math.round(v.fee) || 0, id);
      return true;
    }
    if (v.status === 'refunded') return set('refunded', 'Remboursé chez le prestataire');
    if (p.status === 'pending' && ['failed', 'cancelled'].includes(v.status)) return set(v.status);
    return false;
  });

  const running = new Map();
  const lastRead = new Map();      // au plus une vérification toutes les 3 s par paiement affiché
  setInterval(() => { for (const [k, t] of lastRead) if (Date.now() - t > 60000) lastRead.delete(k); }, 60000).unref();
  function check(p) {
    if (!P || p.provider !== P.name || p.mode !== MODE || !p.provider_ref) return Promise.resolve(null);
    if (running.has(p.id)) return running.get(p.id);
    const job = (async () => {
      const wait = Math.min(600, 20 * 2 ** Math.min(p.checks, 5));
      db.prepare("update payments set checks=checks+1, next_check=datetime('now',?) where id=?").run(`+${wait} seconds`, p.id);
      const v = await P.verify(p);
      if (settle(p.id, v)) changed();
      return v;
    })().finally(() => running.delete(p.id));
    running.set(p.id, job);
    return job;
  }

  // Suivi automatique des paiements en attente, même si l'avis du prestataire n'arrive jamais
  let sweeping = false;
  async function sweep() {
    if (sweeping || !P) return; sweeping = true;
    try {
      db.prepare(`update payments set status='expired', updated_at=datetime('now') where status='pending' and mode=? and (created_at < datetime('now','-${GIVE_UP_H} hours') or (provider_ref is null and created_at < datetime('now','-5 minutes')))`).run(MODE);
      const due = db.prepare("select * from payments where status='pending' and mode=? and provider_ref is not null and next_check <= datetime('now') order by next_check limit 25").all(MODE);
      for (const p of due) {
        try {
          const v = await check(p);
          const old = Date.now() - Date.parse(p.created_at.replace(' ', 'T') + 'Z') > CANCEL_AFTER_H * 3600e3;
          if (v?.status === 'pending' && old) { await P.cancel(p); await check(byId.get(p.id)); }
        } catch (e) { console.error('Paiement, suivi :', e.message); }
      }
    } finally { sweeping = false; }
  }
  if (P) setInterval(sweep, 15000).unref();

  // Contrôle général : chaque paiement compté est revérifié chez le prestataire
  let audit = null;
  async function runAudit() {
    if (audit?.running) return;
    const list = db.prepare("select * from payments where mode=? and status in ('paid','review','failed','cancelled','expired') and provider_ref is not null order by id").all(MODE);
    audit = { running: true, done: 0, total: list.length, ok: 0, unreachable: 0, diffs: [], at: new Date().toISOString() };
    for (const p of list) {
      try {
        const v = await P.verify(p), before = p.status, wasPaid = ['paid', 'review'].includes(before);
        if (settle(p.id, v)) changed();
        const after = byId.get(p.id).status;
        if (before !== after || (wasPaid && (v.status !== 'paid' || v.amount !== p.amount))) audit.diffs.push({ id: p.id, ref: p.ref, before, after, provider: v.status });
        else audit.ok++;
      } catch { audit.unreachable++; }
      audit.done++;
    }
    audit.running = false;
    logAction('Contrôle des paiements', `${audit.ok} conformes, ${audit.diffs.length} écarts, ${audit.unreachable} injoignables`, audit.total);
  }

  const LABEL = { pending: 'En attente', paid: 'Payé', failed: 'Échoué', cancelled: 'Annulé', expired: 'Expiré', review: 'À vérifier', refunded: 'Remboursé' };
  const int = (v, min, max) => (/^\d+$/.test(String(v ?? '').trim()) && +v >= min && +v <= max ? +v : null);

  return {
    MODE, LABEL, enabled, price, maxQty, activePacks, order, start, check, byRef, configured: !!P,
    validPrice: (v) => { const n = int(v, MIN_AMOUNT, 100000); return n === null ? null : String(n); },
    publicInfo: () => (enabled() ? { price: price(), max: maxQty(), packs: activePacks(), test: MODE !== 'live' } : null),
    // Avant de supprimer une chorale : les vrais paiements sont des pièces comptables
    releaseChoir(id) {
      if (db.prepare("select 1 from payments where choir_id=? and mode='live'").get(id)) return false;
      db.prepare("delete from payments where choir_id=? and mode<>'live'").run(id); return true;
    },
    clearTests: () => db.prepare("delete from payments where mode<>'live'").run().changes,

    routesPublic(app, { canOrder, readLimit }) {
      app.post('/api/pay', async (req, res) => {
        const c = await canOrder(req, res); if (!c) return;
        const o = order(req.body);
        if (o.error) return res.status(400).json({ error: o.error });
        const r = await start(c.choir, o, c.ip);
        if (!r) return res.status(502).json({ error: 'Le service de paiement ne répond pas. Rien n\'a été débité. Réessayez dans un instant.' });
        res.json(r);
      });
      app.get('/api/pay/:ref', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (readLimit(req)) return res.status(429).json({ error: 'Patientez un instant.' });
        let p = byRef.get(String(req.params.ref));
        if (!p) return res.status(404).json({ error: 'Paiement introuvable.' });
        if (p.status === 'pending' && P && Date.now() - (lastRead.get(p.id) || 0) > 3000) {
          lastRead.set(p.id, Date.now());
          try { await check(p); } catch (e) { console.error('Paiement, vérification :', e.message); }
          p = byId.get(p.id);
        }
        const c = db.prepare('select id,name,thumb_path from choirs where id=?').get(p.choir_id);
        res.json({ ref: p.ref, status: p.status, votes: p.votes, amount: p.amount, test: p.mode !== 'live', choir: { id: c.id, name: c.name, thumb: c.thumb_path } });
      });
      // CamPay envoie l'avis en GET ou en POST, selon le réglage de l'application
      app.all('/api/pay/webhook/:provider', require('express').urlencoded({ extended: false, limit: '10kb' }), (req, res) => {
        const id = P && req.params.provider === P.name ? P.webhook(req) : null;
        if (!id) return res.status(403).json({ error: 'Refusé' });
        const p = db.prepare('select * from payments where provider=? and mode=? and provider_ref=?').get(P.name, MODE, id);
        res.json({ ok: true });
        if (p) check(p).catch((e) => { console.error('Paiement, avis :', e.message); db.prepare("update payments set next_check=datetime('now','+20 seconds') where id=?").run(p.id); });
      });
      if (MODE !== 'sim') return;
      const h = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
      app.get('/simulation/:ref', (req, res) => {
        const p = byRef.get(String(req.params.ref)); if (!p || p.mode !== 'sim') return res.redirect('/');
        res.set('Cache-Control', 'no-store').type('html').send(`<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Paiement simulé</title><link rel="stylesheet" href="/style.css">
<main style="max-width:460px"><div class="note"><span class="ic">🧪</span><div><b>Page de paiement simulée.</b><br>Aucun argent n'est débité. La vraie page sera celle du prestataire.</div></div>
<div class="block" style="text-align:center"><p style="margin:0;color:var(--muted)">Montant à payer</p><h1 style="font-size:2.6rem">${p.amount.toLocaleString('fr-FR')} F</h1><p>${h(p.votes)} vote${p.votes > 1 ? 's' : ''}</p></div>
<form method="post" style="display:grid;gap:10px;margin-top:18px"><button class="btn vote" name="r" value="paid">Simuler un paiement réussi</button><button class="btn ghost" name="r" value="failed">Simuler un solde insuffisant</button><button class="btn ghost" name="r" value="cancelled">Annuler</button><button class="btn ghost" name="r" value="wait">Revenir sans avoir payé</button></form></main></html>`);
      });
      app.post('/simulation/:ref', require('express').urlencoded({ extended: false, limit: '1kb' }), (req, res) => {
        const p = byRef.get(String(req.params.ref)); if (!p || p.mode !== 'sim') return res.redirect('/');
        if (['paid', 'failed', 'cancelled'].includes(req.body.r)) db.prepare('update payments set sim_state=? where id=? and sim_state is null').run(req.body.r, p.id);
        res.redirect(303, '/paiement/' + p.ref);
      });
    },

    routesAdmin(app, csv) {
      const packs = () => db.prepare('select * from packs order by position,id').all();
      const readPack = (b) => {
        const name = String(b.name || '').trim().slice(0, 40), votes = int(b.votes, 1, 100000), pr = int(b.price, MIN_AMOUNT, MAX_AMOUNT);
        if (!name) return { error: 'Donnez un nom au pack.' };
        if (votes === null) return { error: 'Le nombre de votes doit être un nombre entier, 1 au minimum.' };
        if (pr === null) return { error: `Le prix doit être un nombre entier entre ${MIN_AMOUNT} et ${MAX_AMOUNT} F.` };
        return { name, votes, price: pr, active: b.active === false ? 0 : 1 };
      };
      app.post('/api/admin/packs', (req, res) => {
        const k = readPack(req.body); if (k.error) return res.status(400).json(k);
        db.prepare('insert into packs(name,votes,price,active,position) values(?,?,?,?,(select coalesce(max(position),0)+1 from packs))').run(k.name, k.votes, k.price, k.active);
        logAction('Pack ajouté', `${k.name} : ${k.votes} votes, ${k.price} F`); res.json({ packs: packs() });
      });
      app.post('/api/admin/packs/order', (req, res) => {
        const st = db.prepare('update packs set position=? where id=?');
        db.transaction(() => (Array.isArray(req.body.ids) ? req.body.ids : []).slice(0, 200).forEach((id, i) => st.run(i + 1, +id || 0)))();
        res.json({ packs: packs() });
      });
      app.put('/api/admin/packs/:id', (req, res) => {
        const k = readPack(req.body); if (k.error) return res.status(400).json(k);
        if (!db.prepare('update packs set name=?,votes=?,price=?,active=? where id=?').run(k.name, k.votes, k.price, k.active, +req.params.id).changes) return res.status(404).json({ error: 'Pack introuvable.' });
        logAction('Pack modifié', `${k.name} : ${k.votes} votes, ${k.price} F${k.active ? '' : ' (masqué)'}`); res.json({ packs: packs() });
      });
      app.delete('/api/admin/packs/:id', (req, res) => {
        const k = db.prepare('select * from packs where id=?').get(+req.params.id);
        if (k) { db.prepare('delete from packs where id=?').run(k.id); logAction('Pack supprimé', `${k.name} : ${k.votes} votes, ${k.price} F`); }
        res.json({ packs: packs() });
      });

      const LIST = 'select p.*, c.name as choir from payments p join choirs c on c.id=p.choir_id';
      app.get('/api/admin/pay', (req, res) => {
        const w = ['p.mode=?'], a = [MODE];
        if (LABEL[req.query.status]) { w.push('p.status=?'); a.push(req.query.status); }
        const q = String(req.query.q || '').trim().slice(0, 60);
        if (q) { w.push('(instr(p.ref,upper(?))>0 or instr(p.provider_ref,?)>0 or instr(p.provider_tx,?)>0)'); a.push(q, q, q); }
        const by = db.prepare('select status, count(*) n, sum(amount) amount, sum(votes) votes, sum(fee) fee from payments where mode=? group by status').all(MODE);
        res.json({
          configured: !!P, provider: P?.label || null, mode: MODE, vote_mode: S('vote_mode'), price: price(), packs: packs(), by, audit,
          choirs: db.prepare("select c.id, c.name, sum(p.votes) votes, sum(p.amount) amount, count(*) n from payments p join choirs c on c.id=p.choir_id where p.mode=? and p.status='paid' group by c.id order by votes desc").all(MODE),
          rows: db.prepare(`${LIST} where ${w.join(' and ')} order by p.id desc limit 200`).all(...a)
            .map(({ ip_hash, sim_state, ...x }) => x),
        });
      });
      app.post('/api/admin/pay/audit', (req, res) => {
        if (!P) return res.status(400).json({ error: 'Aucun prestataire de paiement n\'est configuré.' });
        runAudit().catch((e) => { console.error('Contrôle', e); if (audit) audit.running = false; }); res.json({ audit });
      });
      app.post('/api/admin/pay/:id/check', async (req, res) => {
        const p = byId.get(+req.params.id); if (!p) return res.status(404).json({ error: 'Paiement introuvable.' });
        try { const v = await check(p); if (!v) return res.status(400).json({ error: 'Ce paiement ne peut pas être vérifié.' }); } catch { return res.status(502).json({ error: 'Le prestataire ne répond pas. Réessayez.' }); }
        res.json({ status: byId.get(p.id).status, label: LABEL[byId.get(p.id).status] });
      });
      // Décision de l'admin : compter un paiement « à vérifier », ou retirer les votes d'un paiement remboursé
      app.post('/api/admin/pay/:id/decide', (req, res) => {
        const p = byId.get(+req.params.id), to = { count: 'paid', refund: 'refunded' }[req.body.action];
        if (!p || !to) return res.status(404).json({ error: 'Paiement introuvable.' });
        if (!(p.status === 'review' || (p.status === 'paid' && to === 'refunded'))) return res.status(409).json({ error: 'Cette action n\'est pas possible pour ce paiement.' });
        db.prepare("update payments set status=?, note=?, updated_at=datetime('now') where id=?").run(to, to === 'paid' ? `Accepté par l'admin (${p.note || ''})` : 'Marqué remboursé par l\'admin', p.id);
        logAction(to === 'paid' ? 'Paiement accepté' : 'Paiement marqué remboursé', `${p.ref}, ${p.amount} F, ${p.votes} votes`); changed(); res.json({ ok: true });
      });
      app.get('/api/admin/paiements.csv', (req, res) => {
        // une cellule qui commence par = + - @ serait lue comme une formule par Excel
        const safe = (x) => (/^[=+\-@]/.test(String(x ?? '')) ? "'" + x : x);
        res.set('Content-Disposition', 'attachment; filename="augustiniades-paiements.csv"').type('text/csv').send(csv([
          ['N°', 'Date (UTC)', 'Référence', 'Chorale', 'Pack', 'Votes', 'Montant (F)', 'Frais (F)', 'Statut', 'Moyen', 'Réf. prestataire', 'Transaction', 'Payé le (UTC)', 'Remarque', 'Type'],
          ...db.prepare(LIST + ' where p.mode=? order by p.id').all(MODE).map((p) => [p.id, p.created_at, p.ref, p.choir, p.pack_name || 'À l\'unité', p.votes, p.amount, p.fee, LABEL[p.status], p.method, p.provider_ref, p.provider_tx, p.paid_at, p.note, p.mode === 'live' ? 'réel' : 'essai'].map(safe))]));
      });
    },
  };
};
