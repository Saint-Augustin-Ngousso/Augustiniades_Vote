'use strict';
const $app = document.getElementById('app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = (u, o) => fetch(u, { credentials: 'same-origin', ...o }).then(async (r) => ({ ok: r.ok, status: r.status, d: await r.json().catch(() => ({})) })).catch(() => ({ ok: false, d: { error: 'Pas de connexion internet. Vérifiez votre réseau et réessayez.' } }));
const store = { get: (k) => { try { return localStorage.getItem('aug_' + k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem('aug_' + k, v); } catch {} } };
const NOTE_ICON = '<svg viewBox="0 0 48 48"><path d="M20 33.5a4 4 0 1 1-2-3.46V14l14-3v16.5a4 4 0 1 1-2-3.46V16.4l-10 2.15z" fill="currentColor"/></svg>';
const placeholder = (cls = 'ph') => `<div class="${cls}">${NOTE_ICON}</div>`;
let timer, state = {};
const fcfa = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f') + '\u00a0F';
const nv = (n) => `${String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f')}\u00a0vote${n > 1 ? 's' : ''}`;

// Empreinte légère du navigateur (hachée côté serveur)
function fingerprint() {
  let canvas = '';
  try {
    const c = document.createElement('canvas'), x = c.getContext('2d');
    c.width = 220; c.height = 40; x.textBaseline = 'top'; x.font = '16px Arial'; x.fillStyle = '#f60'; x.fillRect(100, 1, 60, 20);
    x.fillStyle = '#069'; x.fillText('Augustiniades ♪ 2026', 2, 15); canvas = c.toDataURL().slice(-64);
  } catch {}
  const n = navigator, parts = [n.userAgent, n.language, (n.languages || []).join(','), n.platform, n.hardwareConcurrency, n.deviceMemory, n.maxTouchPoints,
    screen.width + 'x' + screen.height, screen.colorDepth, devicePixelRatio, Intl.DateTimeFormat().resolvedOptions().timeZone, canvas].join('|');
  let h1 = 0x811c9dc5, h2 = 5381;
  for (let i = 0; i < parts.length; i++) { const c = parts.charCodeAt(i); h1 = Math.imul(h1 ^ c, 16777619) >>> 0; h2 = ((h2 * 33) ^ c) >>> 0; }
  return h1.toString(16) + h2.toString(16);
}

// ---------------------------------------------------------------- Navigation
function go(url, replace) { history[replace ? 'replaceState' : 'pushState']({}, '', url); route(); }
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-link]');
  if (a && !e.metaKey && !e.ctrlKey && a.origin === location.origin) { e.preventDefault(); if (a.pathname !== location.pathname) go(a.pathname); }
});
addEventListener('popstate', route);

function header(s, slim) {
  state = s;
  const t = String(s.title || 'Les Augustiniades').trim(), i = t.lastIndexOf(' ');
  document.getElementById('ev-title').innerHTML = i > 0 ? `${esc(t.slice(0, i))} <em>${esc(t.slice(i + 1))}</em>` : `<em>${esc(t)}</em>`;
  document.getElementById('ev-sub').textContent = s.subtitle || '';
  const st = document.getElementById('status');
  st.hidden = false; st.className = 'pill' + (s.votes_open ? '' : ' off');
  st.lastElementChild.textContent = s.votes_open ? 'Les votes sont ouverts' : 'Les votes sont fermés';
  document.getElementById('top').classList.toggle('slim', !!slim);
  let t0 = document.getElementById('testbar');
  if (s.pay?.test && !t0) { t0 = document.createElement('div'); t0.id = 'testbar'; t0.className = 'testbar'; t0.textContent = 'Site d\'essai : aucun argent réel n\'est débité'; document.body.prepend(t0); }
  else if (!s.pay?.test && t0) t0.remove();
}
function tabs(which) { document.getElementById('t-home').className = which === 'home' ? 'on' : ''; document.getElementById('t-res').className = which === 'res' ? 'on' : ''; }
function dock(html) { let d = document.getElementById('dock'); if (!html) return d && d.remove(); if (!d) { d = document.createElement('div'); d.id = 'dock'; d.className = 'dock'; document.body.appendChild(d); } d.innerHTML = `<div class="dock-in">${html}</div>`; }
const FB = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M13.5 22v-8h2.7l.4-3.2h-3.1V8.8c0-.9.3-1.6 1.6-1.6h1.7V4.4c-.3 0-1.3-.1-2.5-.1-2.5 0-4.1 1.5-4.1 4.2v2.3H7.4V14h2.8v8z"/></svg>';
const TT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M16.6 3c.4 2.3 1.9 3.8 4.2 4v3.1c-1.5.1-2.9-.4-4.2-1.2v6.3c0 3.6-2.7 5.8-5.9 5.8a5.7 5.7 0 0 1-5.8-5.8c0-3.4 2.8-6 6.5-5.7v3.2c-1.7-.3-3.3.7-3.3 2.5 0 1.5 1.2 2.6 2.6 2.6 1.6 0 2.7-1 2.7-3V3z"/></svg>';
function socialCard(s, title = 'Suivez-nous et abonnez-vous&nbsp;!') {
  const soc = s.social || {}, items = [['facebook', 'Facebook', FB, soc.facebook], ['tiktok', 'TikTok', TT, soc.tiktok]].filter((x) => x[3]);
  if (!items.length) return '';
  return `<section class="social"><h2>${title}</h2><p>Retrouvez les Augustiniades, les vidéos des chorales et les résultats sur nos pages.</p>
    <div class="soc-in">${items.map(([k, l, ic, url]) => `<div class="soc ${k}"><img src="/qr.svg?for=${k}" alt="QR code ${l}" width="110" height="110">
      <a class="btn soc-b" href="${esc(url)}" target="_blank" rel="noopener">${ic} ${l}</a></div>`).join('')}</div></section>`;
}
const myVote = () => (state.voted ? { id: +store.get('choir_id') || null, name: store.get('choir_name') } : null);

async function route() {
  clearInterval(timer); dock(); closeSheet();
  const p = location.pathname;
  let m;
  if ((m = p.match(/^\/chorale\/(\d+)/))) await choirPage(+m[1]);
  else if (p === '/resultats') await resultsPage();
  else if (p === '/merci') await thanksPage();
  else if ((m = p.match(/^\/paiement\/(AUG[0-9A-F]{28})$/))) await payPage(m[1]);
  else await homePage();
  $app.classList.remove('fade-in'); void $app.offsetWidth; $app.classList.add('fade-in');
}

// ---------------------------------------------------------------- Palmarès (après la finale)
function palmaresCard(list) {
  const a = list.find((p) => p.key === 'annee'), rest = list.filter((p) => p !== a);
  return `<section class="palm"><div class="palm-k">Palmarès</div>
    ${a ? `<a class="palm-1" href="/chorale/${a.choir_id}" data-link>${a.photo || a.thumb ? `<img src="${esc(a.photo || a.thumb)}" alt="">` : ''}<span>🏆 ${esc(a.title)}</span><h2>${esc(a.name)}</h2></a>` : ''}
    <div class="palm-g">${rest.map((p) => `<a href="/chorale/${p.choir_id}" data-link>${p.thumb ? `<img src="${esc(p.thumb)}" alt="" loading="lazy">` : ''}<div><span>${esc(p.title)}</span><b>${esc(p.person || p.name)}</b>${p.person ? `<small>${esc(p.name)}</small>` : ''}</div></a>`).join('')}</div>
    <p>Merci à toutes les chorales, au jury et à tous les votants&nbsp;!</p></section>`;
}

// ---------------------------------------------------------------- Accueil
async function homePage() {
  tabs('home');
  const { ok, d } = await api('/api/choirs');
  if (!ok) return ($app.innerHTML = `<div class="note err"><span class="ic">⚠️</span><div>${esc(d.error || 'Le site ne répond pas. Réessayez dans un instant.')}</div></div>`);
  header(d);
  const mine = myVote();
  let msg;
  if (d.palmares) msg = palmaresCard(d.palmares);
  else if (d.voted) msg = `<div class="note ok"><span class="ic">✅</span><div><b>Vous avez déjà voté, merci !</b>${mine?.name ? ` Votre voix est allée à <b>${esc(mine.name)}</b>.` : ''}<br><a href="/resultats" data-link>Voir les résultats →</a></div></div>`;
  else if (!d.votes_open) msg = `<div class="note"><span class="ic">🔒</span><div><b>Les votes sont fermés pour le moment.</b><br>Vous pouvez quand même découvrir les chorales et leurs vidéos.</div></div>`;
  else if (d.pay) msg = `<ol class="steps"><li>Choisissez une chorale</li><li>Choisissez vos votes</li><li>Payez en sécurité</li></ol><p class="pay-l">1 vote = <b>${fcfa(d.pay.price)}</b>. Vous pouvez voter autant de fois que vous le souhaitez.</p>`;
  else msg = `<ol class="steps"><li>Choisissez une chorale</li><li>Regardez sa vidéo</li><li>Votez&nbsp;!</li></ol>`;
  const cards = d.choirs.map((c, i) => `
    <a class="card${mine?.id === c.id ? ' mine' : ''}" href="/chorale/${c.id}" data-link>
      ${c.thumb ? `<img class="ph" src="${esc(c.thumb)}" alt="" loading="${i < 2 ? 'eager' : 'lazy'}" decoding="async">` : placeholder()}
      <span class="num">N° ${i + 1}</span>
      ${c.video || c.youtube ? '<span class="play">▶ Vidéo</span>' : ''}
      <div class="card-b"><h3>${esc(c.name)}${mine?.id === c.id ? ' <span class="badge">Votre vote</span>' : ''}</h3><span class="go" aria-hidden="true">→</span></div>
    </a>`).join('');
  $app.innerHTML = msg + `<div class="sec-t"><h2>Les chorales</h2><span>${d.choirs.length} ${d.palmares ? 'finalistes' : 'en compétition'}</span></div>` +
    (d.choirs.length ? `<div class="grid">${cards}</div>` : `<div class="empty"><span class="big">🎶</span><h2>Bientôt ici</h2>Les chorales seront présentées très prochainement.</div>`) + socialCard(d);
}

// ---------------------------------------------------------------- Page chorale
async function choirPage(id) {
  tabs('home');
  const { ok, d } = await api('/api/choirs/' + id);
  if (!ok) return go('/', true);
  header(d, true);
  const c = d.choir, mine = myVote();
  document.title = `${c.name} – ${d.title}`;
  let media = '';
  if (c.video) media = `<div class="video" id="vid"><button class="poster" style="${c.photo ? `background-image:url('${esc(c.photo)}')` : ''}" aria-label="Lire la vidéo de ${esc(c.name)}"><span></span><em>Appuyez pour regarder la prestation</em></button></div>`;
  else if (c.youtube) media = `<div class="video" id="vid"><button class="poster" style="background-image:url('${c.photo ? esc(c.photo) : `https://i.ytimg.com/vi/${c.youtube}/hqdefault.jpg`}')" aria-label="Lire la vidéo"><span></span><em>Appuyez pour regarder la prestation</em></button></div>`;
  $app.innerHTML = `
    <a class="back" href="/" data-link>← Toutes les chorales</a>
    <div class="choir-h${c.photo ? '' : ' noimg'}">${c.photo ? `<img src="${esc(c.photo)}" alt="Photo de la chorale ${esc(c.name)}">` : ''}<div class="cap"><h1>${esc(c.name)}</h1></div></div>
    ${media ? `<section class="block"><h2>🎬 La prestation</h2>${media}<p class="hint">Astuce : en wifi, la vidéo se charge plus vite.</p></section>` : ''}
    ${c.description ? `<section class="block"><h2>À propos</h2><p>${esc(c.description)}</p></section>` : ''}
    <div class="share"><button class="btn ghost" id="share">Partager cette chorale</button></div>`;
  const vid = document.getElementById('vid');
  if (vid) vid.querySelector('.poster').onclick = () => {
    vid.innerHTML = c.video
      ? `<video controls autoplay playsinline preload="none" ${c.photo ? `poster="${esc(c.photo)}"` : ''} src="${esc(c.video)}"></video>`
      : `<iframe src="https://www.youtube-nocookie.com/embed/${c.youtube}?autoplay=1&rel=0&playsinline=1" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen title="Vidéo"></iframe>`;
  };
  document.getElementById('share').onclick = async () => {
    const data = { title: c.name, text: `Votez pour ${c.name} aux ${d.title} !`, url: location.origin + '/chorale/' + c.id };
    if (navigator.share) { try { await navigator.share(data); } catch {} }
    else { open('https://wa.me/?text=' + encodeURIComponent(data.text + ' ' + data.url), '_blank'); }
  };
  if (d.voted) dock(mine?.id === c.id ? `<div class="btn done">✓ Vous avez voté pour cette chorale</div>` : `<a class="btn done" href="/resultats" data-link>✓ Vous avez déjà voté · Voir les résultats</a>`);
  else if (!d.votes_open) dock(`<div class="btn done" style="color:var(--muted)">🔒 Les votes sont fermés</div>`);
  else { dock(`<button class="btn vote" id="vote">Voter pour cette chorale</button>`); document.getElementById('vote').onclick = () => (d.pay ? paySheet(c, d) : confirmSheet(c, d)); }
}

// ---------------------------------------------------------------- Confirmation du vote
let tsWidget = null;
function closeSheet() { const s = document.getElementById('sheet'); if (s) s.remove(); tsWidget = null; }
function loadTurnstile() {
  if (window.turnstile) return Promise.resolve();
  return new Promise((ok) => { const s = document.createElement('script'); s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'; s.onload = ok; s.onerror = ok; document.head.appendChild(s); });
}
async function confirmSheet(c, d) {
  const bg = document.createElement('div');
  bg.className = 'sheet-bg'; bg.id = 'sheet';
  bg.innerHTML = `<div class="sheet" role="dialog" aria-modal="true" aria-labelledby="sh-t">
    <div class="grab"></div>
    <div class="who">${c.thumb ? `<img src="${esc(c.thumb)}" alt="">` : placeholder()}<div><small style="color:var(--muted)">Vous votez pour</small><h2 id="sh-t">${esc(c.name)}</h2></div></div>
    <p>Vous ne pourrez voter <b>qu'une seule fois</b>. Confirmez-vous votre choix&nbsp;?</p>
    <div class="ts" id="ts"></div>
    <div id="sh-msg"></div>
    <button class="btn vote" id="ok">Oui, je vote !</button>
    <button class="btn ghost" id="no">Non, je réfléchis encore</button></div>`;
  document.body.appendChild(bg);
  const okB = bg.querySelector('#ok');
  bg.onclick = (e) => { if (e.target === bg) closeSheet(); };
  bg.querySelector('#no').onclick = closeSheet;
  okB.focus();
  let tsToken = null;
  if (d.turnstile) {
    okB.disabled = true; okB.textContent = 'Vérification en cours…';
    await loadTurnstile();
    if (window.turnstile) tsWidget = turnstile.render('#ts', { sitekey: d.turnstile, appearance: 'interaction-only', language: 'fr',
      callback: (t) => { tsToken = t; okB.disabled = false; okB.textContent = 'Oui, je vote !'; },
      'error-callback': () => { okB.disabled = false; okB.textContent = 'Oui, je vote !'; } });
    else { okB.disabled = false; okB.textContent = 'Oui, je vote !'; }
  }
  okB.onclick = async () => {
    okB.disabled = true; okB.textContent = 'Envoi de votre vote…';
    const send = () => api('/api/vote', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ choir_id: c.id, fp: fingerprint(), lt: store.get('token') || '', turnstile: tsToken }) });
    let r = await send();
    if (!r.ok && r.d.reload) { await api('/api/state'); await new Promise((ok) => setTimeout(ok, 1800)); r = await send(); }   // page expirée : nouveau jeton puis 2e essai
    if (r.ok) {
      store.set('token', r.d.token); store.set('choir_id', c.id); store.set('choir_name', c.name);
      return go('/merci');
    }
    if (r.d.already) { store.set('voted', '1'); }
    bg.querySelector('#sh-msg').innerHTML = `<div class="note err"><span class="ic">${r.d.already ? 'ℹ️' : '⚠️'}</span><div>${esc(r.d.error || 'Une erreur est survenue. Réessayez.')}${r.d.already ? '<br><a href="/resultats" data-link>Voir les résultats →</a>' : ''}</div></div>`;
    if (r.d.already || r.status === 403) { okB.remove(); bg.querySelector('#no').textContent = 'Fermer'; }
    else { okB.disabled = false; okB.textContent = 'Réessayer'; if (tsWidget !== null && window.turnstile) turnstile.reset(tsWidget); }
  };
}

// ---------------------------------------------------------------- Vote payant : choix du pack, puis page du prestataire
async function paySheet(c, d) {
  const { price, packs, max } = d.pay;
  let sel = packs.length ? { pack: packs[0] } : { qty: 1 }, qty = 1, tsToken = null;
  const bg = document.createElement('div');
  bg.className = 'sheet-bg'; bg.id = 'sheet';
  bg.innerHTML = `<div class="sheet pay" role="dialog" aria-modal="true" aria-labelledby="sh-t">
    <div class="grab"></div>
    <div class="who">${c.thumb ? `<img src="${esc(c.thumb)}" alt="">` : placeholder()}<div><small style="color:var(--muted)">Vous votez pour</small><h2 id="sh-t">${esc(c.name)}</h2></div></div>
    ${packs.length ? `<div class="packs" role="radiogroup" aria-label="Choisissez un pack">${packs.map((k) => { const save = k.votes * price - k.price;
      return `<button type="button" class="pack" role="radio" data-p="${k.id}"><b>${nv(k.votes)}</b><span>${fcfa(k.price)}</span>${k.name.trim().toLowerCase() !== `${k.votes} votes` ? `<small>${esc(k.name)}</small>` : ''}${save > 0 ? `<em>${fcfa(save)} de moins</em>` : ''}</button>`; }).join('')}</div>` : ''}
    <div class="qty" role="radio" tabindex="0"><div><b>${packs.length ? 'Autre nombre' : 'Nombre de votes'}</b><small>${fcfa(price)} le vote</small></div>
      <div class="qty-c"><button type="button" data-q="-1" aria-label="Un vote de moins">−</button><input id="q" type="text" inputmode="numeric" value="1" maxlength="6" aria-label="Nombre de votes"><button type="button" data-q="1" aria-label="Un vote de plus">+</button></div></div>
    <div class="ts" id="ts"></div><div id="sh-msg" aria-live="polite"></div>
    <button class="btn vote" id="ok"></button>
    <button class="btn ghost" id="no">Annuler</button>
    <p class="pay-s">🔒 Le paiement se fait sur la page sécurisée de notre partenaire. Ne donnez votre code secret à personne, même à un membre de la paroisse.</p></div>`;
  document.body.appendChild(bg);
  const okB = bg.querySelector('#ok'), inp = bg.querySelector('#q');
  let busy = false;
  const draw = () => {
    bg.querySelectorAll('.pack').forEach((b) => { const on = sel.pack?.id === +b.dataset.p; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    bg.querySelector('.qty').classList.toggle('on', !sel.pack); bg.querySelector('.qty').setAttribute('aria-checked', !sel.pack);
    const okQ = sel.pack || (qty >= 1 && qty <= max);
    okB.disabled = busy || !okQ || (d.turnstile && !tsToken);
    okB.textContent = busy ? 'Ouverture du paiement…' : !okQ ? `Entre 1 et ${max} votes` : sel.pack ? `Payer ${fcfa(sel.pack.price)} · ${nv(sel.pack.votes)}` : `Payer ${fcfa(qty * price)} · ${nv(qty)}`;
  };
  bg.onclick = (e) => {
    if (e.target === bg && !busy) return closeSheet();
    const p = e.target.closest('.pack'), q = e.target.closest('[data-q]');
    if (p) sel = { pack: packs.find((k) => k.id === +p.dataset.p) };
    else if (e.target.closest('.qty')) { sel = { qty: 1 }; if (q) { qty = Math.min(max, Math.max(1, (qty || 0) + +q.dataset.q)); inp.value = qty; } }
    else return;
    draw();
  };
  inp.oninput = () => { inp.value = inp.value.replace(/\D/g, ''); qty = +inp.value || 0; sel = { qty: 1 }; draw(); };
  bg.querySelector('#no').onclick = closeSheet;
  draw();
  if (d.turnstile) {
    await loadTurnstile();
    if (window.turnstile) tsWidget = turnstile.render('#ts', { sitekey: d.turnstile, appearance: 'interaction-only', language: 'fr', callback: (t) => { tsToken = t; draw(); } });
    else { tsToken = 'indisponible'; draw(); }
  }
  okB.onclick = async () => {
    // Onglet ouvert tout de suite (sinon bloqué par le navigateur) : notre page reste ouverte et affiche la confirmation
    const win = window.open('', '_blank');
    busy = true; draw();
    const send = () => api('/api/pay', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ choir_id: c.id, ...(sel.pack ? { pack_id: sel.pack.id } : { qty }), turnstile: tsToken }) });
    let r = await send();
    if (!r.ok && r.d.reload) { await api('/api/state'); await new Promise((ok) => setTimeout(ok, 1800)); r = await send(); }
    if (r.ok) {
      try { sessionStorage.setItem('pay:' + r.d.ref, r.d.url); } catch {}
      if (!win || win.closed) return location.assign(r.d.url);
      win.opener = null; win.location.href = r.d.url;
      closeSheet(); return go('/paiement/' + r.d.ref);
    }
    if (win) win.close();
    busy = false; if (d.turnstile && window.turnstile && tsWidget !== null) { tsToken = null; turnstile.reset(tsWidget); }
    draw();
    bg.querySelector('#sh-msg').innerHTML = `<div class="note err"><span class="ic">⚠️</span><div>${esc(r.d.error || 'Une erreur est survenue. Réessayez.')}</div></div>`;
  };
}
addEventListener('pageshow', (e) => { if (e.persisted) route(); });   // retour arrière depuis la page de paiement

async function payPage(ref) {
  tabs('');
  const st = await api('/api/state');
  if (st.ok) header(st.d, true);
  let last = null, tries = 0, payUrl = '';
  try { payUrl = sessionStorage.getItem('pay:' + ref) || ''; } catch {}
  const draw = async () => {
    const { ok, d, status } = await api('/api/pay/' + ref);
    if (location.pathname !== '/paiement/' + ref) return;
    if (!ok) { if (status === 404) { clearInterval(timer); $app.innerHTML = '<div class="empty"><h2>Paiement introuvable</h2><a href="/" data-link>Retour à l\'accueil</a></div>'; } return; }
    const slow = d.status === 'pending' && ++tries > 20;
    if (d.status !== 'pending') clearInterval(timer);
    if (last === d.status + slow) return; last = d.status + slow;
    const again = `<a class="btn vote" href="/chorale/${d.choir.id}" data-link>`, code = `<span class="count">Référence à garder en cas de question :<br><code class="ref">${esc(d.ref)}</code></span>`;
    const V = {
      paid: ['', 'Merci&nbsp;!', `<b>${nv(d.votes)}</b> pour <b>${esc(d.choir.name)}</b> ${d.votes > 1 ? 'ont bien été comptés' : 'a bien été compté'}. Que Dieu bénisse toutes nos chorales&nbsp;!`, `${again}Voter encore</a><a class="btn ghost" href="/resultats" data-link>Voir les résultats</a>`],
      pending: ['wait', slow ? 'Toujours en attente' : 'Vérification du paiement…', slow ? 'Si vous avez validé le paiement, vos votes seront ajoutés dès sa confirmation, même si vous fermez cette page. Ne payez pas une deuxième fois.' : 'Payez dans l\'onglet de paiement, puis validez la demande sur votre téléphone. Cette page se met à jour toute seule.', `${/^https:\/\//.test(payUrl) ? `<a class="btn vote" href="${esc(payUrl)}" target="_blank" rel="noopener">Ouvrir la page de paiement</a>` : ''}<a class="btn ghost" href="/chorale/${d.choir.id}" data-link>Revenir à la chorale</a>`],
      review: ['wait', 'Paiement à vérifier', 'Votre paiement est bien arrivé, mais il doit être vérifié par l\'organisation avant d\'être compté. Gardez votre référence.', ''],
      refunded: ['no', 'Paiement remboursé', 'Ce paiement a été remboursé. Les votes correspondants ne sont pas comptés.', ''],
    }[d.status] || ['no', 'Paiement non abouti', 'Aucun vote n\'a été ajouté. Vérifiez votre solde puis réessayez.', `${again}Réessayer</a>`];
    $app.innerHTML = `<div class="thanks"><div class="check ${V[0]}">${V[0] === 'wait' ? '<span>⏳</span>' : V[0] === 'no' ? '<span>✕</span>' : '<svg viewBox="0 0 52 52"><path d="M14 27l8 8 16-17"/></svg>'}</div>
      <h1>${V[1]}</h1><p>${V[2]}</p><div class="pay-a">${V[3]}</div>${code}</div>${d.status === 'paid' && st.ok ? socialCard(st.d, 'Un dernier geste : abonnez-vous&nbsp;!') : ''}`;
  };
  timer = setInterval(draw, 4000);
  await draw();
}

// ---------------------------------------------------------------- Merci
async function thanksPage() {
  tabs('');
  const { d } = await api('/api/state');
  header(d, true);
  const name = store.get('choir_name');
  if (!d.voted) return go('/', true);
  $app.innerHTML = `<div class="thanks">
    <div class="check"><svg viewBox="0 0 52 52"><path d="M14 27l8 8 16-17"/></svg></div>
    <h1>Merci&nbsp;!</h1>
    <p>Votre vote${name ? ` pour <b>${esc(name)}</b>` : ''} a bien été enregistré. Que Dieu bénisse toutes nos chorales&nbsp;!</p>
    <a class="btn pri" href="/resultats" data-link>Voir les résultats</a>
    <span class="count" id="cd">Redirection vers les résultats dans 10 s…</span></div>${socialCard(d, 'Un dernier geste : abonnez-vous&nbsp;!')}`;
  let n = 10;
  timer = setInterval(() => { n--; const el = document.getElementById('cd'); if (el) el.textContent = `Redirection vers les résultats dans ${n} s…`; if (n <= 0) { clearInterval(timer); go('/resultats', true); } }, 1000);
}

// ---------------------------------------------------------------- Résultats
async function resultsPage() {
  tabs('res');
  const st = await api('/api/state');
  if (st.ok) header(st.d, true);
  const mine = myVote();
  const draw = async () => {
    const { ok, d } = await api('/api/results');
    if (!ok) return;
    if (d.hidden) {
      $app.innerHTML = `<div class="empty"><span class="big">🤫</span><h2>Suspense…</h2>Les résultats seront dévoilés à la fin du concours.<br>${mine?.name ? `<br>Vous avez voté pour <b>${esc(mine.name)}</b>. Merci&nbsp;!` : state.voted ? '<br>Votre vote est bien enregistré. Merci&nbsp;!' : state.votes_open ? '<br><a class="btn vote" style="max-width:320px;margin:10px auto 0" href="/" data-link>Je vote maintenant</a>' : ''}</div>`;
      return;
    }
    if (!document.querySelector('.res')) {
      $app.innerHTML = `<div class="sec-t"><h2>Classement</h2><span id="tot"></span></div><div class="res" id="res"></div>
        ${!state.voted && state.votes_open ? '<div style="margin-top:20px"><a class="btn vote" href="/" data-link>Je vote moi aussi</a></div>' : ''}
        <p class="hint" style="text-align:center;margin-top:18px">Mise à jour automatique toutes les 10 secondes</p>`;
    }
    const first = !document.querySelector('.rr');
    document.getElementById('tot').textContent = `${d.total} vote${d.total > 1 ? 's' : ''}`;
    document.getElementById('res').innerHTML = d.rows.map((r, i) => `
      <div class="rr${mine?.id === r.id ? ' mine' : ''}"><span class="rk">${i + 1}</span>
        ${r.thumb ? `<img src="${esc(r.thumb)}" alt="">` : placeholder()}
        <div><div class="top-l"><span>${esc(r.name)}${mine?.id === r.id ? ' <span class="badge">Votre choix</span>' : ''}</span><b>${String(r.pct).replace('.', ',')} %</b></div>
        <div class="tr"><i data-w="${r.pct}" style="width:${first ? 0 : r.pct}%"></i></div><small>${r.votes} voix</small></div></div>`).join('');
    requestAnimationFrame(() => document.querySelectorAll('.tr i').forEach((el) => (el.style.width = el.dataset.w + '%')));
  };
  await draw();
  timer = setInterval(draw, 10000);
}

route();
