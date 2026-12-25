'use strict';
// Tests des votes payants : node --test test/paiement.test.js   (serveurs locaux jetables, faux CamPay, aucun argent)
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const crypto = require('crypto'), http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const Database = require('better-sqlite3');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HOOK = 'cle-avis', PORT = 34871, FPORT = 34872;

// ---- Faux CamPay
const KEY = 'jeton-permanent';
const fake = { links: new Map(), txs: new Map(), down: false };
const fakeSrv = http.createServer((q, r) => {
  let b = ''; q.on('data', (c) => (b += c)).on('end', () => {
    const out = (data, code = 200) => { r.writeHead(code, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(data ?? { message: 'erreur' })); };
    if (fake.down) return out(null, 503);
    if (q.headers.authorization !== 'Token ' + KEY) return out({ detail: 'Invalid token' }, 401);
    const j = b ? JSON.parse(b) : {}, p = q.url.replace('/api', '');
    if (q.method === 'POST' && p === '/get_payment_link/') {
      if (j.currency !== 'XAF' || !/^\d+$/.test(j.amount) || !/^[0-9a-f-]{36}$/.test(j.external_reference)) return out(null, 400);
      const id = 'ref-' + (fake.links.size + 1); fake.links.set(id, j); return out({ link: 'https://pay.example/' + id, reference: id });
    }
    const m = p.match(/^\/transaction\/([^/]+)\/$/);
    if (m && fake.txs.has(m[1])) return out(fake.txs.get(m[1]));
    out({ message: 'Not found' }, 404);
  });
});
// Le votant paie sur la page CamPay
const pay = (id, x = {}) => { const l = fake.links.get(id); fake.txs.set(id, { reference: id, status: 'SUCCESSFUL', amount: l.amount + '.00', app_amount: String(+l.amount - 3), currency: 'XAF', operator: 'MTN', code: 'CP-' + id, external_reference: l.external_reference, ...x }); };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (secret = HOOK, head = { alg: 'HS256', typ: 'JWT' }, body = { iat: Math.floor(Date.now() / 1000), source: 'CamPay' }) => { const u = `${b64(head)}.${b64(body)}`; return `${u}.${crypto.createHmac('sha256', secret).update(u).digest('base64url')}`; };

// ---- Site
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aug-')), U = `http://127.0.0.1:${PORT}`;
let proc, db, vn, adm, choirA, choirB;
const boot = async (envx) => {
  proc = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, PORT, HOST: '127.0.0.1', DATA_DIR: dir, ADMIN_PASSWORD: 'motdepasse-test', SALT: 'sel-test', PUBLIC_URL: U, ...envx } });
  proc.err = ''; proc.stderr.on('data', (c) => (proc.err += c));
  for (let i = 0; i < 100; i++) { try { await fetch(U + '/api/state'); return; } catch { await sleep(50); } }
  throw new Error(proc.err);
};
const kill = () => new Promise((r) => { proc.once('exit', r); proc.kill(); });
const J = (u, body, cookie = vn, method = 'POST') => fetch(U + u, { method, headers: { 'Content-Type': 'application/json', cookie: cookie || '' }, body: body === undefined ? undefined : JSON.stringify(body) }).then(async (r) => ({ s: r.status, d: await r.json().catch(() => null), h: r.headers }));
const A = (u, body, m) => J(u, body, adm, m);
const hook = (id, o = {}) => {
  const d = { status: 'SUCCESSFUL', reference: id, amount: '999999', currency: 'XAF', signature: o.sig ?? jwt() };
  const u = U + '/api/pay/webhook/' + (o.provider || 'campay');
  return (o.get ? fetch(u + '?' + new URLSearchParams(d)) : fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(d) })).then((r) => ({ s: r.status }));
};
const fresh = async () => { const r = await fetch(U + '/api/state'); vn = r.headers.get('set-cookie').split(';')[0]; await sleep(1600); };
const row = (ref) => db.prepare('select * from payments where ref=?').get(ref);
const votes = async (id) => (await (await fetch(U + '/api/admin/state', { headers: { cookie: adm } })).json()).choirs.find((c) => c.id === id).votes;
const buy = async (o) => { const r = await J('/api/pay', { choir_id: choirA, ...o }); assert.equal(r.s, 200, JSON.stringify(r.d)); return { ref: r.d.ref, id: row(r.d.ref).provider_ref }; };
const until = async (f) => { for (let i = 0; i < 60; i++) { if (await f()) return; await sleep(50); } assert.fail('délai dépassé'); };

const TZ = { PAY_PROVIDER: 'campay', PAY_MODE: 'sandbox', CAMPAY_TOKEN: KEY, CAMPAY_WEBHOOK_KEY: HOOK, CAMPAY_BASE_URL: `http://127.0.0.1:${FPORT}/api` };
before(async () => {
  await new Promise((r) => fakeSrv.listen(FPORT, '127.0.0.1', r));
  await boot(TZ);
  db = new Database(path.join(dir, 'data.db'));
  choirA = Number(db.prepare("insert into choirs(name,category) values('Chorale A','langue')").run().lastInsertRowid);
  choirB = Number(db.prepare("insert into choirs(name,category) values('Chorale B','langue')").run().lastInsertRowid);
  adm = (await J('/api/admin/login', { password: 'motdepasse-test' }, '')).h.get('set-cookie').split(';')[0];
  assert.equal((await A('/api/admin/settings', { vote_mode: 'paid' })).d.vote_mode, 'paid');
  await fresh();
});
after(async () => { await kill(); fakeSrv.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('le navigateur ne fixe ni le prix ni le nombre de votes', async () => {
  const k = db.prepare('select * from packs where votes=10').get();
  const { ref, id } = await buy({ pack_id: k.id, amount: 1, price: 1, votes: 100000, qty: 500 });
  assert.equal(row(ref).amount, 1000); assert.equal(row(ref).votes, 10); assert.equal(fake.links.get(id).amount, '1000'); assert.equal(fake.links.get(id).redirect_url, `${U}/paiement/${ref}`);
  for (const qty of [0, -5, 1.5, '3', 1e9, null, NaN, [2]]) assert.equal((await J('/api/pay', { choir_id: choirA, qty })).s === 200, false, String(qty));
  await fresh();
});
test('sans paiement confirmé, aucun vote, même avec un avis bien signé', async () => {
  const n = await votes(choirA), { ref, id } = await buy({ qty: 3 });
  assert.equal((await hook(id)).s, 200); await sleep(200);
  assert.equal(row(ref).status, 'pending'); assert.equal(await votes(choirA), n);
});
test('avis mal signé, falsifié ou sans signature : refusé', async () => {
  const { ref, id } = await buy({ qty: 2 }); pay(id); const t = jwt();
  for (const sig of [jwt('faux'), '', 'abc', jwt(HOOK, { alg: 'none' }), t.slice(0, -2) + 'xx', jwt(HOOK, undefined, { exp: 1 })]) assert.equal((await hook(id, { sig })).s, 403, sig);
  assert.equal((await hook(id, { provider: 'sim' })).s, 403);
  await sleep(100); assert.equal(row(ref).status, 'pending');
});
test('avis en GET (réglage CamPay) : accepté, puis revérifié', async () => {
  await fresh(); const { ref, id } = await buy({ qty: 1 }); pay(id);
  assert.equal((await hook(id, { get: true })).s, 200); await until(() => row(ref).status === 'paid');
});
test('un paiement reçu dix fois ne compte qu\'une fois', async () => {
  await fresh(); const n = await votes(choirA), { ref, id } = await buy({ qty: 7 }); pay(id);
  await Promise.all([...Array(10)].map(() => hook(id))); await Promise.all([...Array(5)].map(() => fetch(U + '/api/pay/' + ref)));
  await until(() => row(ref).status === 'paid'); await hook(id); await sleep(100);
  assert.equal(await votes(choirA), n + 7); assert.equal(row(ref).method, 'MTN MoMo'); assert.equal(row(ref).fee, 3); assert.equal(row(ref).provider_tx, 'CP-' + id);
});
test('montant, devise, référence ou transaction qui ne correspondent pas : mis de côté', async () => {
  await fresh(); const n = await votes(choirA);
  for (const x of [{ amount: '100.00' }, { currency: 'USD' }, { external_reference: '00000000-0000-4000-8000-000000000000' }, { code: db.prepare("select provider_tx t from payments where status='paid'").get().t }]) {
    const { ref, id } = await buy({ qty: 5 }); pay(id, x); await hook(id);
    await until(() => row(ref).status !== 'pending'); assert.equal(row(ref).status, 'review', JSON.stringify(x));
  }
  assert.equal(await votes(choirA), n);
});
test('échec puis succès tardif : crédité ; remboursement par l\'admin : votes retirés', async () => {
  await fresh(); const n = await votes(choirA), { ref, id } = await buy({ qty: 4 });
  await fetch(U + '/api/pay/' + ref); assert.equal(row(ref).status, 'pending');                  // pas encore de transaction chez CamPay
  pay(id, { status: 'FAILED' }); await hook(id); await until(() => row(ref).status === 'failed');
  pay(id); await hook(id); await until(() => row(ref).status === 'paid'); assert.equal(await votes(choirA), n + 4);
  assert.equal((await A(`/api/admin/pay/${row(ref).id}/decide`, { action: 'refund' })).s, 200); assert.equal(await votes(choirA), n);
  await hook(id); await sleep(150); assert.equal(row(ref).status, 'refunded');
});
test('clé refusée ou panne du prestataire : rien n\'est débité', async () => {
  await fresh(); fake.down = true; const r = await J('/api/pay', { choir_id: choirA, qty: 1 }); fake.down = false;
  assert.equal(r.s, 502); assert.match(r.d.error, /Rien n'a été débité/);
});
test('avis perdu : le serveur retrouve seul le paiement', { timeout: 40000 }, async () => {
  await fresh(); const { ref, id } = await buy({ qty: 6 }); pay(id);
  db.prepare("update payments set next_check=datetime('now','-1 second') where ref=?").run(ref);
  for (let i = 0; i < 36 && row(ref).status === 'pending'; i++) await sleep(500);
  assert.equal(row(ref).status, 'paid');
});
test('clôture : accepté dans les 15 min, à vérifier ensuite, plus aucun achat', async () => {
  await fresh(); const a = await buy({ qty: 1 }), b = await buy({ qty: 1 });
  await A('/api/admin/settings', { votes_open: false });
  assert.equal((await J('/api/pay', { choir_id: choirA, qty: 1 })).s, 403);
  pay(a.id); await hook(a.id); await until(() => row(a.ref).status === 'paid');
  db.prepare("update settings set value=? where key='votes_closed_at'").run(String(Date.now() - 16 * 60000));
  pay(b.id); await hook(b.id); await until(() => row(b.ref).status === 'review');
  const n = await votes(choirA); assert.equal((await A(`/api/admin/pay/${row(b.ref).id}/decide`, { action: 'count' })).s, 200); assert.equal(await votes(choirA), n + 1);
  await A('/api/admin/settings', { votes_open: true });
});
test('le vote gratuit est fermé en mode payant, l\'admin est protégée', async () => {
  assert.equal((await J('/api/vote', { choir_id: choirA, fp: 'abcdef12' })).s, 403);
  for (const [u, m] of [['/api/admin/packs', 'POST'], ['/api/admin/pay', 'GET'], ['/api/admin/paiements.csv', 'GET'], ['/api/admin/pay/1/decide', 'POST'], ['/api/admin/packs/1', 'DELETE']])
    assert.equal((await fetch(U + u, { method: m })).status, 401, u);
  assert.equal((await fetch(U + '/simulation/' + db.prepare('select ref from payments').get().ref, { redirect: 'manual' })).status, 302);
});
test('packs : ajout, contrôle, modification, masquage, suppression', async () => {
  for (const x of [{ name: '', votes: 5, price: 500 }, { name: 'x', votes: 0, price: 500 }, { name: 'x', votes: 1.5, price: 500 }, { name: 'x', votes: 5, price: 50 }, { name: 'x', votes: 5, price: 9e9 }]) assert.equal((await A('/api/admin/packs', x)).s, 400);
  const k = (await A('/api/admin/packs', { name: 'Famille', votes: '30', price: '2500' })).d.packs.at(-1); assert.equal(k.votes, 30);
  await fresh(); const { ref, id } = await buy({ pack_id: k.id });
  await A('/api/admin/packs/' + k.id, { name: 'Famille', votes: 40, price: 9000, active: false }, 'PUT');
  assert.equal((await J('/api/pay', { choir_id: choirA, pack_id: k.id })).s, 400);
  assert.equal((await (await fetch(U + '/api/state')).json()).pay.packs.some((p) => p.id === k.id), false);
  await A('/api/admin/packs/' + k.id, undefined, 'DELETE');
  pay(id); await hook(id); await until(() => row(ref).status === 'paid'); assert.equal(row(ref).votes, 30); assert.equal(row(ref).amount, 2500);
});
test('contrôle général : signale un paiement compté que CamPay ne confirme plus', async () => {
  const p = db.prepare("select * from payments where status='paid' order by id desc").get(); fake.txs.get(p.provider_ref).status = 'FAILED';
  await A('/api/admin/pay/audit', {}); let a; await until(async () => { a = (await A('/api/admin/pay', undefined, 'GET')).d.audit; return a && !a.running; });
  assert.ok(a.diffs.some((d) => d.ref === p.ref && d.provider === 'failed')); assert.equal(a.unreachable, 0);
});
test('les paiements d\'essai ne comptent plus quand le mode change ; les réels ne s\'effacent pas', async () => {
  assert.ok((await votes(choirA)) > 0); await kill();
  await boot({});                                                  // prestataire retiré : votes fermés, pas de retour au gratuit
  const s = await (await fetch(U + '/api/state')).json(); assert.equal(s.votes_open, false); assert.equal(s.pay, null);
  await fresh(); assert.equal((await J('/api/vote', { choir_id: choirA, fp: 'abcdef12' })).s, 403);
  assert.equal(await votes(choirA), 0);
  db.prepare("insert into payments(ref,choir_id,votes,amount,status,mode,provider,provider_ref) values('AUGREEL',?,1,100,'paid','live','campay','R1')").run(choirB);
  await A('/api/admin/reset', { confirm: 'EFFACER' }); assert.deepEqual(db.prepare('select ref from payments').all(), [{ ref: 'AUGREEL' }]);
  assert.equal((await A('/api/admin/choirs/' + choirB, undefined, 'DELETE')).s, 409); assert.equal((await A('/api/admin/choirs/' + choirA, undefined, 'DELETE')).s, 200);
  await kill();
  for (const e of [{ ...TZ, PAY_MODE: 'live' }, { ...TZ, CAMPAY_TOKEN: '' }, { ...TZ, CAMPAY_WEBHOOK_KEY: '' }]) {   // configurations dangereuses : le site refuse de démarrer
    const c = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), stdio: 'ignore', env: { PATH: process.env.PATH, PORT: PORT + 5, DATA_DIR: dir, PUBLIC_URL: U, ...e } });
    assert.notEqual(await Promise.race([new Promise((r) => c.once('exit', r)), sleep(5000).then(() => (c.kill(), 0))]), 0);
  }
  await boot({});
});
