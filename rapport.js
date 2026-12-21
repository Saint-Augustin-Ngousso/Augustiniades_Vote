'use strict';
/* Rapports PDF des Augustiniades (charte des attestations : bordeaux, or, crème, Playfair Display + Poppins) */
const PDFDocument = require('pdfkit');
const path = require('path');
const fs = require('fs');
const sharp = require('sharp');

const A = (f) => path.join(__dirname, 'assets', 'rapport', f);
const LOGO = fs.readFileSync(A('logo.png'));
const C = { bx: '#6b0f22', bx1: '#750f24', bx2: '#37050f', or: '#ffc733', orf: '#a87408', creme: '#fdf1e0', papier: '#fffcf6', ligne: '#eadcc3', zebre: '#fbf3e4', encre: '#2c1218', gris: '#7d6a62' };
const W = 595.28, H = 841.89, M = 48, IW = W - 2 * M;

const nb = (x, d = 2) => (x === null || x === undefined ? '–' : x.toLocaleString('fr-FR', { maximumFractionDigits: d }).replace(/[\u202f\u00a0]/g, ' '));
const nb2 = (x) => (x === null || x === undefined ? '–' : x.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const ord = (n) => (n === 1 ? '1re' : n + 'e');
const cap = (s) => { s = String(s || '').trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
const nomCol = (n) => cap(n).replace(/\s+(\S+)$/, '\n$1');   // nom sur 2 lignes en tête de colonne
const moy = (v) => { const x = v.filter((y) => y !== null && y !== undefined); return x.length ? x.reduce((a, y) => a + y, 0) / x.length : null; };

function losange(d, x, y, r, col) { d.moveTo(x, y - r).lineTo(x + r, y).lineTo(x, y + r).lineTo(x - r, y).closePath().fill(col); }
function cadre(d, col, los) {
  d.lineWidth(1.4).rect(18, 18, W - 36, H - 36).stroke(col);
  d.lineWidth(0.6).rect(24, 24, W - 48, H - 48).stroke(col);
  for (const x of [24, W - 24]) for (const y of [24, H - 24]) losange(d, x, y, 6, los);
}
function fondBordeaux(d) {
  const g = d.linearGradient(0, 0, W, H); g.stop(0, C.bx1).stop(1, C.bx2);
  d.rect(0, 0, W, H).fill(g); cadre(d, C.or, C.or);
}
// Texte ajusté : réduit la taille jusqu'à tenir sur une ligne
function ligne(d, txt, x, y, w, { font = 'R', size = 10, min = 6, color = C.encre, align = 'left', cs = 0 } = {}) {
  d.font(font); let s = size;
  while (s > min && d.fontSize(s).widthOfString(txt, { characterSpacing: cs }) > w) s -= 0.25;
  d.fontSize(s).fillColor(color);
  const tw = d.widthOfString(txt, { characterSpacing: cs });
  const px = align === 'center' ? x + (w - tw) / 2 : align === 'right' ? x + w - tw : x;
  d.text(txt, px, y + (size - s) * 0.6, { lineBreak: false, characterSpacing: cs });
}

class Rapport {
  constructor(titre, sousTitre) {
    this.d = new PDFDocument({ size: 'A4', margin: 0, bufferPages: true, autoFirstPage: false, info: { Title: titre, Author: 'Paroisse Saint-Augustin de Ngousso', Subject: 'Les Augustiniades 2026' } });
    for (const [k, f] of Object.entries({ R: 'Poppins-Regular', M: 'Poppins-Medium', S: 'Poppins-SemiBold', B: 'Poppins-Bold', P: 'Playfair-Bold', I: 'Playfair-Italic' })) this.d.registerFont(k, A(f + '.ttf'));
    this.logo = this.d.openImage(LOGO); this.pied = sousTitre || titre; this.sombres = new Set(); this.n = -1;
  }
  page(titre, sur, signet) {
    const d = this.d; d.addPage(); this.n++;
    d.rect(0, 0, W, H).fill(C.papier); cadre(d, '#d9a92b', C.bx);
    d.image(this.logo, M, 40, { width: 40 });
    ligne(d, 'PAROISSE SAINT-AUGUSTIN DE NGOUSSO', M + 52, 45, 260, { font: 'S', size: 7.5, color: C.orf, cs: 1.3 });
    ligne(d, 'Augustiniades 2026 · Finale · Concours des chorales', M + 52, 59, 300, { size: 8, color: C.gris });
    d.lineWidth(0.6).moveTo(M, 90).lineTo(W - M, 90).stroke('#d9a92b');
    let y = 104;
    if (sur) { ligne(d, sur.toUpperCase(), M, y, IW, { font: 'S', size: 8, color: C.orf, cs: 1.4 }); y += 14; }
    ligne(d, titre, M, y, IW, { font: 'P', size: 24, color: C.bx, min: 14 });
    if (signet) d.outline.addItem(signet);
    this.y = y + 42; return this;
  }
  titre(t) { const d = this.d; losange(d, M + 4, this.y + 9, 4, C.or); ligne(d, t, M + 15, this.y, IW - 15, { font: 'P', size: 13.5, color: C.bx }); this.y += 25; }
  note(t, o = {}) { const d = this.d; d.font(o.font || 'R').fontSize(o.size || 8.5).fillColor(o.color || C.gris); d.text(t, M, this.y, { width: IW, align: o.align || 'left', lineGap: 2 }); this.y = d.y + (o.apres ?? 10); }
  // cols : [{t, w, a, f}] ; lignes : tableaux de textes ; opts.fort(i) met une ligne en valeur
  table(cols, lignes, { h = 23, th = 27, fort = () => false, total = null, size = 9 } = {}) {
    const d = this.d, tw = cols.reduce((a, c) => a + c.w, 0), k = IW / tw; let y = this.y;
    d.roundedRect(M, y, IW, th, 5).fill(C.bx); d.rect(M, y + th - 6, IW, 6).fill(C.bx);
    let x = M;
    for (const c of cols) {
      const cw = c.w * k, L = String(c.t).split('\n');
      L.forEach((t, i) => ligne(d, t, x + 5, y + (th - L.length * 9.5) / 2 + i * 9.5 - 0.5, cw - 10, { font: i ? 'R' : 'S', size: i ? 6.8 : 7.6, min: 5, color: i ? '#f3d9a0' : C.creme, align: c.a || 'left' })); x += cw;
    }
    y += th;
    lignes.forEach((r, i) => {
      const f = fort(i);
      d.rect(M, y, IW, h).fill(f ? '#fff0c4' : i % 2 ? C.zebre : '#ffffff'); x = M;
      cols.forEach((c, j) => { const cw = c.w * k; ligne(d, String(r[j] ?? ''), x + 5, y + h / 2 - size * 0.72, cw - 10, { font: c.f || (f && j === 0 ? 'S' : 'R'), size, color: c.c || C.encre, align: c.a || 'left' }); x += cw; });
      d.lineWidth(0.4).moveTo(M, y + h).lineTo(M + IW, y + h).stroke(C.ligne); y += h;
    });
    if (total) {
      d.rect(M, y, IW, h + 3).fill('#f4e2bd'); x = M;
      cols.forEach((c, j) => { const cw = c.w * k; ligne(d, String(total[j] ?? ''), x + 5, y + (h + 3) / 2 - size * 0.72, cw - 10, { font: 'B', size, color: C.bx, align: c.a || 'left' }); x += cw; }); y += h + 3;
    }
    d.lineWidth(0.8).rect(M, this.y + th, IW, y - this.y - th).stroke('#dcc79c');
    this.y = y + 16;
  }
  cartes(items, h = 56) {
    const d = this.d, g = 9, w = (IW - g * (items.length - 1)) / items.length;
    items.forEach((c, i) => {
      const x = M + i * (w + g);
      d.roundedRect(x, this.y, w, h, 7).fillAndStroke(c.fort ? C.bx : '#ffffff', c.fort ? C.bx : '#e3cfa4');
      ligne(d, c.v, x + 6, this.y + 8, w - 12, { font: 'P', size: 18, color: c.fort ? C.or : C.bx, align: 'center' });
      ligne(d, c.t, x + 5, this.y + 35, w - 10, { font: 'M', size: 7.6, min: 5.5, color: c.fort ? C.creme : C.gris, align: 'center' });
    });
    this.y += h + 16;
  }
  signatures(liste, y) {
    const d = this.d, w = IW / liste.length;
    liste.forEach(([r, n], i) => {
      const x = M + i * w;
      ligne(d, r.toUpperCase(), x + 6, y, w - 12, { font: 'S', size: 7.2, min: 5, color: C.orf, cs: 0.5, align: 'center' });
      d.lineWidth(0.6).moveTo(x + 14, y + 58).lineTo(x + w - 14, y + 58).stroke('#c9982a');
      if (n) ligne(d, n, x + 6, y + 64, w - 12, { font: 'S', size: 9, color: C.encre, align: 'center' });
    });
  }
  fin() {
    const d = this.d, r = d.bufferedPageRange();
    for (let i = 0; i < r.count; i++) {
      if (this.sombres.has(i)) continue;
      d.switchToPage(i);
      ligne(d, this.pied, M, H - 46, IW - 90, { size: 7.2, color: C.gris });
      if (r.count > 1) ligne(d, `Page ${i + 1} / ${r.count}`, W - M - 80, H - 46, 80, { font: 'M', size: 7.2, color: C.gris, align: 'right' });
    }
    d.end(); return d;
  }
}

const OFFICIELS = [['Le Président du Conseil Jeune', 'Thibaut Kamdem'], ["L'Aumônier des chorales", 'Abbé Landry TIGOTSAP'], ['Le Curé de la paroisse', 'Mgr Engelbert FOUDA']];
const JOUR = '18 décembre 2026';

/* D = { final, choirs:[{id,name,category,photo}], jurors, criteria, sc:{'c:j:k':v}, prix:[{title,name,person}], stats, uploads } */
const critDe = (D, cat) => D.criteria.filter((k) => !k.category || k.category === cat);
const val = (D, c, j, k) => { const v = D.sc[`${c}:${j}:${k}`]; return v === undefined ? null : v; };
const totalJ = (D, c, j) => { const v = critDe(D, c.category).map((k) => val(D, c.id, j.id, k.id)); return v.length && v.every((x) => x !== null) ? v.reduce((a, x) => a + x, 0) : null; };
const court = (n) => n.replace(/^Chorale\s+(des\s+|les\s+)?/i, '');

async function photo(D, c, w, h) {
  if (!c || !c.photo) return null;
  try { return await sharp(path.join(D.uploads, path.basename(c.photo))).resize(w * 3, h * 3, { fit: 'cover', position: 'attention' }).jpeg({ quality: 84 }).toBuffer(); } catch { return null; }
}
function vignette(d, img, x, y, s, col = C.or) {
  d.save(); d.circle(x + s / 2, y + s / 2, s / 2).clip();
  if (img) d.image(img, x, y, { width: s, height: s }); else d.rect(x, y, s, s).fill(C.bx);
  d.restore(); d.lineWidth(1.6).circle(x + s / 2, y + s / 2, s / 2).stroke(col);
}

// Page de notation d'une chorale : tous les jurés, tous les critères, total final
async function pageChorale(R, D, c, signet) {
  const d = R.d, r = D.final.rows.find((x) => x.id === c.id), F = D.final, crit = critDe(D, c.category), max = crit.reduce((a, k) => a + k.max_points, 0);
  R.page(c.name, `Fiche de notation · Catégorie ${F.cats[c.category]}`, signet);
  vignette(d, await photo(D, c, 62, 62), W - M - 62, 98, 62);
  R.y += 2;
  const nCat = F.rows.filter((x) => x.category === c.category).length;
  R.cartes([{ v: `${nb2(r.final)}`, t: 'Note finale / 100', fort: true }, { v: ord(r.cat_rank), t: `sur ${nCat} · ${F.cats[c.category]}` }, { v: ord(r.rank), t: `sur ${F.rows.length} · Classement général` }, { v: nb(r.votes), t: `votes en ligne (${nb(r.pct, 1)} %)` }]);
  R.titre('Notes du jury par critère');
  const M2 = crit.map((k) => moy(D.jurors.map((j) => val(D, c.id, j.id, k.id))));
  R.table([{ t: 'Critère', w: 118, f: 'M' }, { t: 'Barème', w: 40, a: 'center' }, ...D.jurors.map((j) => ({ t: nomCol(j.name), w: 60, a: 'center' })), { t: 'Moyenne', w: 52, a: 'center', f: 'S', c: C.bx }],
    crit.map((k, i) => [k.name, nb(k.max_points), ...D.jurors.map((j) => nb(val(D, c.id, j.id, k.id))), nb2(M2[i])]),
    { total: ['Total', nb(max), ...D.jurors.map((j) => nb(totalJ(D, c, j))), nb2(r.jury_avg)], h: 20, th: 30 });
  R.titre('Calcul de la note finale');
  const w = F.weights;
  R.table([{ t: 'Composante', w: 150, f: 'M' }, { t: 'Résultat obtenu', w: 190 }, { t: 'Poids', w: 60, a: 'center' }, { t: 'Points', w: 80, a: 'right', f: 'S', c: C.bx }],
    [['Prestation (jury)', `Moyenne ${nb2(r.jury_avg)} / ${nb(r.jury_max)}`, `${nb(w.jury)} %`, `${nb2(r.pts_jury)} / ${nb(w.jury)}`],
      ['Vote en ligne', `${nb(r.votes)} votes sur ${nb(F.total)}`, `${nb(w.online)} %`, `${nb2(r.pts_online)} / ${nb(w.online)}`],
      ['Note du clergé (comportement)', `${nb(r.clergy_raw)} / ${nb(F.clergy_max)}`, `${nb(w.clergy)} %`, `${nb2(r.pts_clergy)} / ${nb(w.clergy)}`]],
    { total: ['Note finale', '', '100 %', `${nb2(r.final)} / 100`], h: 20, th: 24 });
  R.titre('Niveau par critère (moyenne du jury)');
  crit.forEach((k, i) => {
    const p = M2[i] === null ? 0 : M2[i] / k.max_points, y = R.y;
    ligne(d, k.name, M, y, 118, { font: 'M', size: 8.5 });
    d.roundedRect(M + 125, y + 2, 310, 8, 4).fill('#f1e4ca'); if (p > 0) d.roundedRect(M + 125, y + 2, Math.max(8, 310 * p), 8, 4).fill(C.bx);
    ligne(d, `${Math.round(p * 100)} %`, M + 445, y, IW - 445, { font: 'S', size: 8.5, color: C.bx, align: 'right' }); R.y += 14.3;
  });
  R.y += 2;
  const prix = D.prix.filter((p) => p.choir_id === c.id).reverse();
  if (prix.length) {
    d.roundedRect(M, R.y, IW, 26 + prix.length * 15, 7).fillAndStroke('#fff0c4', '#e2bd5a');
    ligne(d, 'DISTINCTIONS OBTENUES', M + 14, R.y + 8, 300, { font: 'S', size: 7.5, color: C.orf, cs: 1 });
    prix.forEach((p, i) => { losange(d, M + 18, R.y + 27 + i * 15, 3, C.bx); ligne(d, p.title + (p.person ? ` – ${p.person}` : ''), M + 28, R.y + 20 + i * 15, IW - 45, { font: 'S', size: 9.5, color: C.bx }); });
  }
}

// Fiche individuelle : une chorale notée par un juré
async function ficheJure(D, c, j) {
  const R = new Rapport(`Fiche de notation – ${c.name} – ${cap(j.name)}`, `Fiche individuelle · ${c.name} · ${cap(j.name)}`), d = R.d, crit = critDe(D, c.category), max = crit.reduce((a, k) => a + k.max_points, 0), t = totalJ(D, c, j);
  R.page(c.name, `Fiche individuelle de notation · ${D.final.cats[c.category]}`);
  vignette(d, await photo(D, c, 62, 62), W - M - 62, 98, 62);
  R.y += 2;
  R.cartes([{ v: cap(j.name), t: 'Membre du jury' }, { v: `${nb(t)} / ${nb(max)}`, t: 'Total attribué', fort: true }]);
  R.titre('Notes attribuées');
  R.table([{ t: 'Critère', w: 220, f: 'M' }, { t: 'Barème', w: 80, a: 'center' }, { t: 'Note', w: 90, a: 'center', f: 'B', c: C.bx }, { t: '% du barème', w: 90, a: 'center' }],
    crit.map((k) => { const v = val(D, c.id, j.id, k.id); return [k.name, nb(k.max_points), nb(v), v === null ? '–' : Math.round((v / k.max_points) * 100) + ' %']; }),
    { h: 32, size: 11, total: ['Total', nb(max), nb(t), t === null ? '–' : Math.round((t / max) * 100) + ' %'] });
  R.note(`Finale du ${JOUR}, chapelle de Ngousso. La note de prestation de la chorale est la moyenne des totaux des ${D.jurors.length} membres du jury ; elle compte pour ${nb(D.final.weights.jury)} % de la note finale.`);
  R.signatures([['Le membre du jury', cap(j.name)], ["Le comité d'organisation", '']], Math.max(R.y + 40, 600));
  return R.fin();
}

function tablesJure(R, D, j) {
  for (const cat of Object.keys(D.final.cats)) {
    const crit = critDe(D, cat), ch = D.choirs.filter((c) => c.category === cat); if (!ch.length) continue;
    const max = crit.reduce((a, k) => a + k.max_points, 0);
    R.titre(`Catégorie ${D.final.cats[cat]}`);
    R.table([{ t: 'Chorale', w: 135, f: 'M' }, ...crit.map((k) => ({ t: `${k.name.replace(' vestimentaire', '').replace(' scénique', '').replace(' vocale', '').replace('Choix du chant', 'Chant').replace(' technique', '')}\n/ ${nb(k.max_points)}`, w: 52, a: 'center' })), { t: `Total\n/ ${nb(max)}`, w: 52, a: 'center', f: 'B', c: C.bx }],
      ch.map((c) => [court(c.name), ...crit.map((k) => nb(val(D, c.id, j.id, k.id))), nb(totalJ(D, c, j))]), { h: 27, th: 32 });
  }
}
async function releveJure(D, j) {
  const R = new Rapport(`Relevé de notes – ${cap(j.name)}`, `Relevé des notes attribuées par ${cap(j.name)}`);
  R.page(cap(j.name), 'Membre du jury · Relevé des notes attribuées');
  tablesJure(R, D, j);
  R.signatures([['Le membre du jury', cap(j.name)], ["Le comité d'organisation", '']], Math.max(R.y + 30, 640));
  return R.fin();
}
async function rapportChorale(D, c) { const R = new Rapport(`Notation – ${c.name}`, `Fiche de notation · ${c.name}`); await pageChorale(R, D, c); return R.fin(); }

async function rapportGeneral(D) {
  const F = D.final, w = F.weights, R = new Rapport('Rapport officiel – Les Augustiniades 2026', 'Rapport officiel des Augustiniades 2026'), d = R.d;
  const parId = Object.fromEntries(D.choirs.map((c) => [c.id, c])), annee = D.prix.find((p) => p.key === 'annee');
  // Couverture
  d.addPage(); R.n++; R.sombres.add(0); fondBordeaux(d); d.outline.addItem('Couverture');
  d.image(R.logo, W / 2 - 34, 74, { width: 68 });
  ligne(d, 'PAROISSE SAINT-AUGUSTIN DE NGOUSSO', 60, 158, W - 120, { font: 'S', size: 11, color: C.or, cs: 2.4, align: 'center' });
  ligne(d, 'RAPPORT OFFICIEL', 50, 186, W - 100, { font: 'P', size: 42, color: C.creme, cs: 2, align: 'center' });
  d.roundedRect(W / 2 - 150, 254, 300, 42, 9).fill(C.or); ligne(d, 'LES AUGUSTINIADES 2026', W / 2 - 140, 264, 280, { font: 'B', size: 17, color: C.bx2, cs: 0.6, align: 'center' });
  ligne(d, 'FINALE · CONCOURS DES CHORALES', 60, 312, W - 120, { size: 9.5, color: C.creme, cs: 2, align: 'center' });
  if (annee) {
    const im = await photo(D, parId[annee.choir_id], 190, 190); vignette(d, im, W / 2 - 95, 362, 190);
    ligne(d, "Chorale de l'année", 60, 572, W - 120, { font: 'I', size: 19, color: C.or, align: 'center' });
    ligne(d, annee.name, 60, 599, W - 120, { font: 'P', size: 29, color: C.creme, align: 'center' });
  }
  d.lineWidth(0.7).moveTo(150, 668).lineTo(W - 150, 668).stroke(C.or);
  ligne(d, 'Résultats, palmarès et notes détaillées du jury', 60, 684, W - 120, { size: 10.5, color: C.creme, align: 'center' });
  ligne(d, `Finale du ${JOUR} · Chapelle de Ngousso`, 60, 706, W - 120, { font: 'M', size: 10.5, color: C.or, align: 'center' });

  // Synthèse et palmarès
  R.page('Synthèse et palmarès', 'Les résultats en un coup d’œil', 'Synthèse et palmarès');
  R.cartes([{ v: nb(F.rows.length), t: 'chorales finalistes' }, { v: nb(D.jurors.length), t: 'membres du jury' }, { v: nb(D.stats.notes), t: 'notes du jury saisies' }, { v: nb(F.total), t: 'votes en ligne' }]);
  R.titre('Palmarès');
  const ordre = ['annee', 'classique', 'langue', 'revelation', 'choregraphie', 'maitre'], liste = ordre.map((k) => D.prix.find((p) => p.key === k)).filter(Boolean);
  for (const p of liste) {
    const f = p.key === 'annee', h = f ? 84 : 62, y = R.y, s = h - 20;
    d.roundedRect(M, y, IW, h, 9).fillAndStroke(f ? C.bx : '#ffffff', f ? C.bx : '#e3cfa4');
    vignette(d, await photo(D, parId[p.choir_id], s, s), M + 14, y + 10, s);
    const x = M + 30 + s, wT = IW - s - 44;
    ligne(d, p.title.toUpperCase(), x, y + (f ? 17 : 11), wT, { font: 'S', size: f ? 9 : 8, color: f ? C.or : C.orf, cs: 1.1 });
    ligne(d, p.person || p.name, x, y + (f ? 34 : 25), wT, { font: 'P', size: f ? 22 : 15.5, color: f ? C.creme : C.bx });
    if (p.person) ligne(d, p.name, x + wT - 200, y + 29, 190, { font: 'M', size: 9, color: C.gris, align: 'right' });
    R.y += h + 9;
  }

  // Classement général
  R.page('Classement général', 'Tableau des notes totales', 'Classement général');
  R.table([{ t: 'Rang', w: 32, a: 'center', f: 'B', c: C.bx }, { t: 'Chorale', w: 122, f: 'M' }, { t: 'Catégorie', w: 54 }, { t: `Moy. jury\n/ 60`, w: 46, a: 'center' }, { t: `Prestation\n/ ${nb(w.jury)}`, w: 52, a: 'center' }, { t: 'Votes', w: 40, a: 'center' }, { t: `En ligne\n/ ${nb(w.online)}`, w: 46, a: 'center' }, { t: `Clergé\n/ ${nb(w.clergy)}`, w: 42, a: 'center' }, { t: 'Total\n/ 100', w: 50, a: 'center', f: 'B', c: C.bx }],
    F.rows.map((r) => [ord(r.rank), court(r.name), F.cats[r.category], nb2(r.jury_avg), nb2(r.pts_jury), nb(r.votes), nb2(r.pts_online), nb2(r.pts_clergy), nb2(r.final)]), { h: 27, th: 32, fort: (i) => i < 1 });
  R.titre('Mode de calcul (règlement intérieur, article 4)');
  R.note(`Prestation en présentiel : moyenne des ${D.jurors.length} membres du jury sur 60 points, ramenée sur ${nb(w.jury)}.\nVote en ligne : part des ${nb(F.total)} votes reçus, ramenée sur ${nb(w.online)}.\nNote du clergé (comportement) : ramenée sur ${nb(w.clergy)}.`, { size: 9, color: C.encre, apres: 14 });
  R.titre('Note finale par chorale');
  const mx = Math.max(...F.rows.map((r) => r.final), 1);
  for (const r of F.rows) {
    const y = R.y, L = 285, k = L / mx; let x = M + 145;
    ligne(d, court(r.name), M, y, 138, { font: 'M', size: 8.5 });
    for (const [v, col] of [[r.pts_jury, C.bx], [r.pts_online, C.or], [r.pts_clergy, '#c98a5a']]) { d.rect(x, y + 1, v * k, 11).fill(col); x += v * k; }
    ligne(d, nb2(r.final), M + 438, y, IW - 438, { font: 'B', size: 9, color: C.bx, align: 'right' }); R.y += 18.5;
  }
  R.y += 5; let lx = M + 145;
  for (const [t, col] of [['Prestation', C.bx], ['Vote en ligne', C.or], ['Clergé', '#c98a5a']]) { d.rect(lx, R.y + 2, 8, 8).fill(col); ligne(d, t, lx + 12, R.y, 80, { size: 8, color: C.gris }); lx += 85; }

  // Classement par catégorie
  R.page('Classement par catégorie', 'Classique et en langue', 'Classement par catégorie');
  for (const cat of Object.keys(F.cats)) {
    const rs = F.rows.filter((r) => r.category === cat); if (!rs.length) continue;
    R.titre(`Catégorie ${F.cats[cat]}`);
    R.table([{ t: 'Rang', w: 40, a: 'center', f: 'B', c: C.bx }, { t: 'Chorale', w: 170, f: 'M' }, { t: `Prestation\n/ ${nb(w.jury)}`, w: 64, a: 'center' }, { t: `En ligne\n/ ${nb(w.online)}`, w: 60, a: 'center' }, { t: `Clergé\n/ ${nb(w.clergy)}`, w: 60, a: 'center' }, { t: 'Total\n/ 100', w: 64, a: 'center', f: 'B', c: C.bx }],
      rs.map((r) => [ord(r.cat_rank), court(r.name), nb2(r.pts_jury), nb2(r.pts_online), nb2(r.pts_clergy), nb2(r.final)]), { h: 28, th: 32, fort: (i) => i === 0 });
  }

  // Totaux par juré + vote en ligne
  R.page('Notes totales du jury', 'Total attribué par chaque membre, sur 60 points', 'Notes totales du jury');
  R.table([{ t: 'Chorale', w: 130, f: 'M' }, ...D.jurors.map((j) => ({ t: nomCol(j.name), w: 60, a: 'center' })), { t: 'Moyenne\n/ 60', w: 56, a: 'center', f: 'B', c: C.bx }],
    F.rows.slice().sort((a, b) => (b.jury_avg ?? 0) - (a.jury_avg ?? 0)).map((r) => [court(r.name), ...D.jurors.map((j) => nb(totalJ(D, parId[r.id], j))), nb2(r.jury_avg)]), { h: 25, th: 32 });
  R.titre('Vote en ligne');
  R.note(`Votes enregistrés du ${D.stats.debut} au ${D.stats.fin} (heure du Cameroun).`, { apres: 8 });
  R.table([{ t: 'Chorale', w: 200, f: 'M' }, { t: 'Votes', w: 80, a: 'center' }, { t: 'Part des votes', w: 90, a: 'center' }, { t: `Points / ${nb(w.online)}`, w: 90, a: 'center', f: 'S', c: C.bx }],
    F.rows.slice().sort((a, b) => b.votes - a.votes).map((r) => [court(r.name), nb(r.votes), nb2((r.votes / (F.total || 1)) * 100) + ' %', nb2(r.pts_online)]), { h: 20, th: 24, size: 8.5, total: ['Total', nb(F.total), '100 %', nb(w.online)] });

  // Une page par chorale, puis une page par juré
  for (const r of F.rows) await pageChorale(R, D, parId[r.id], `Fiche – ${court(r.name)}`);
  for (const j of D.jurors) { R.page(cap(j.name), 'Membre du jury · Relevé des notes attribuées', `Jury – ${cap(j.name)}`); tablesJure(R, D, j); }

  // Validation
  R.page('Validation du rapport', 'Signatures', 'Validation');
  R.note(`Le présent rapport rassemble les résultats de la grande finale des Augustiniades 2026, tenue le ${JOUR} à la chapelle de Ngousso, sur le thème du Temps de Noël. Les notes sont celles saisies pendant la finale par l'organisation, au nom de chaque membre du jury.`, { size: 10, color: C.encre, apres: 26 });
  R.titre('Membres du jury');
  for (let i = 0; i < D.jurors.length; i += 3) { R.signatures([0, 1, 2].map((k) => D.jurors[i + k]).map((j) => (j ? ['Membre du jury', cap(j.name)] : null)).filter(Boolean), R.y + 4); R.y += 104; }
  R.y += 12; R.titre('Pour la paroisse');
  ligne(d, 'Fait à Ngousso, le ........................................', M, R.y, IW, { font: 'M', size: 10, color: C.orf, align: 'center' });
  R.signatures(OFFICIELS, R.y + 34);
  return R.fin();
}

module.exports = { rapportGeneral, rapportChorale, ficheJure, releveJure };
