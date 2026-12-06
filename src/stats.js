/**
 * Le moteur d'associations de Growth — les mathématiques, et rien d'autre.
 *
 * Ce fichier est séparé de src/App.jsx pour UNE raison : il est testable.
 * Tout le reste de l'application se vérifie en ouvrant la page ; un filtre
 * statistique, non — on ne voit pas à l'œil nu qu'une correction pour tests
 * multiples est mal posée, et le jour où elle l'est, l'application affiche
 * des « découvertes » fausses avec le même aplomb que les vraies.
 *
 *   node scripts/test-stats.mjs
 *
 * Aucune dépendance, aucun accès au DOM, aucune date : les fonctions de date
 * sont injectées (veilleDe) pour que ce fichier reste du calcul pur.
 */

// ── Les trois réglages qui décident de ce qui s'affiche ───────────────────
// En dessous de LIENS_MIN_JOURS jours communs, un coefficient de corrélation
// n'est qu'un reflet du hasard. LIENS_R_MIN écarte les liens trop faibles
// pour se voir à l'œil nu, même vrais. LIENS_FDR est volontairement large
// (10 %) : on cherche des pistes à tester, pas des preuves à publier.
export const LIENS_MIN_JOURS  = 25;
export const LIENS_R_MIN      = 0.30;
export const LIENS_FDR        = 0.10;
export const LIENS_MAX_CARTES = 14;

export const moy = a => a.reduce((x, y) => x + y, 0) / a.length;
export const pearson = (xs, ys) => {
  const n = xs.length; if (n < 3) return 0;
  const mx = moy(xs), my = moy(ys);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const a = xs[i] - mx, b = ys[i] - my; sxy += a * b; sxx += a * a; syy += b * b; }
  if (sxx <= 0 || syy <= 0) return 0;
  return sxy / Math.sqrt(sxx * syy);
};
// Loi normale par l'approximation d'Abramowitz & Stegun (7.1.26) : quatre
// chiffres justes, aucune dépendance. Avec n ≥ 25, la transformation de
// Fisher rend le z assez fiable pour ce qu'on en fait (classer, pas publier).
const erf = (x) => {
  const s = x < 0 ? -1 : 1; x = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * x);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return s * y;
};
export const pDeR = (r, n) => {
  if (n < 5) return 1;
  const rr = Math.max(-0.9999, Math.min(0.9999, r));
  const z = Math.abs(Math.atanh(rr)) * Math.sqrt(n - 3);
  return Math.max(0, Math.min(1, 2 * (1 - 0.5 * (1 + erf(z / Math.SQRT2)))));
};
// Retire la pente du temps. `ts` est l'écart en jours depuis le premier point
// commun : deux séries mesurées à des dates irrégulières ne doivent pas être
// « détendancées » comme si les points étaient équidistants.
export const sansTendance = (ts, vs) => {
  const mt = moy(ts), mv = moy(vs);
  let num = 0, den = 0;
  for (let i = 0; i < ts.length; i++) { num += (ts[i] - mt) * (vs[i] - mv); den += (ts[i] - mt) ** 2; }
  if (den <= 0) return vs;
  const b = num / den;
  return vs.map((v, i) => v - b * (ts[i] - mt));
};
export const mediane = (a) => { const b = [...a].sort((x, y) => x - y); const m = b.length >> 1;
  return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };

// ─── LE CROISEMENT ───────────────────────────────────────────────────────────
// `veilleDe` est injecté : ce fichier ne connaît rien aux dates, il ne sait
// que demander « quelle est la clé de la veille de ce jour ». C'est ce qui
// permet de le tester avec des jours numérotés 0, 1, 2…
export function trouverLiens(vars, jours, veilleDe) {
  const index = {}; jours.forEach((d, i) => { index[d] = i; });
  const lies = (a, b) => a.famille === b.famille
    || (a.contient || []).includes(b.id) || (b.contient || []).includes(a.id);

  const brut = [];
  // On compte TOUS les croisements tentés, pas seulement ceux qui passent le
  // seuil : c'est ce nombre-là qu'il faut dire à l'écran, parce que c'est lui
  // qui explique pourquoi la correction est nécessaire.
  let essais = 0;
  const essai = (X, Y, decale) => {
    const xs = [], ys = [], ts = [];
    for (const d of jours) {
      const dx = decale ? veilleDe(d) : d;
      const vx = X.vals[dx], vy = Y.vals[d];
      if (vx == null || vy == null) continue;
      xs.push(vx); ys.push(vy); ts.push(index[d]);
    }
    const n = xs.length;
    if (n < LIENS_MIN_JOURS) return;
    essais++;
    const r = pearson(xs, ys);
    if (!isFinite(r)) return;
    // TOUS les croisements tentés entrent ici, même les tout petits r. C'est
    // la correction d'une erreur qu'un test a attrapée : ne garder que les
    // r ≥ 0,30 AVANT de corriger pour les tests multiples revenait à ne
    // corriger que sur une vingtaine de tests au lieu de huit cents, et
    // quatorze liens de bruit pur passaient. Le seuil sur r sert à ne pas
    // montrer un lien vrai mais invisible : il s'applique APRÈS.
    brut.push({ X, Y, decale, xs, ys, ts, n, r, p: pDeR(r, n) });
  };
  for (let i = 0; i < vars.length; i++) {
    for (let j = i + 1; j < vars.length; j++) {
      if (lies(vars[i], vars[j])) continue;
      essai(vars[i], vars[j], false);
    }
  }
  for (const A of vars) for (const B of vars) {
    if (A === B || lies(A, B)) continue;
    essai(A, B, true);
  }
  if (!brut.length) return { liens: [], testes: essais, candidats: 0 };


  // Benjamini-Hochberg sur l'ENSEMBLE des croisements : on garde le plus
  // grand rang dont p ≤ (rang/m)·q. m est le nombre de tests réellement
  // effectués — c'est tout l'intérêt de la méthode.
  const m = brut.length;
  const tries = [...brut].sort((a, b) => a.p - b.p);
  let kMax = 0;
  tries.forEach((t, k) => { if (t.p <= ((k + 1) / m) * LIENS_FDR) kMax = k + 1; });
  // Puis seulement, le seuil d'amplitude : un lien statistiquement net mais
  // minuscule n'apprend rien à personne.
  const retenus = tries.slice(0, kMax).filter(t => Math.abs(t.r) >= LIENS_R_MIN);

  const solides = [];
  for (const t of retenus) {
    // 1. sans le jour le plus extrême
    const mx = moy(t.xs), my = moy(t.ys);
    let pire = 0, pireV = -1;
    for (let i = 0; i < t.n; i++) {
      const v = Math.abs((t.xs[i] - mx) * (t.ys[i] - my));
      if (v > pireV) { pireV = v; pire = i; }
    }
    const xs2 = t.xs.filter((_, i) => i !== pire), ys2 = t.ys.filter((_, i) => i !== pire);
    const r2 = pearson(xs2, ys2);
    if (Math.sign(r2) !== Math.sign(t.r) || Math.abs(r2) < 0.22 || pDeR(r2, t.n - 1) > 0.05) continue;

    // 2. sans la tendance commune dans le temps
    const r3 = pearson(sansTendance(t.ts, t.xs), sansTendance(t.ts, t.ys));
    if (Math.sign(r3) !== Math.sign(t.r) || Math.abs(r3) < 0.20 || pDeR(r3, t.n) > 0.05) continue;

    // Présentation : on coupe X à sa médiane et on compare la moyenne de Y
    // des deux côtés. « Les jours où j'ai dormi plus de 7 h 18 » se comprend
    // sans savoir ce qu'est un coefficient de corrélation ; r = 0,7, non.
    const med = mediane(t.xs);
    const hautY = [], basY = [];
    for (let i = 0; i < t.n; i++) (t.xs[i] > med ? hautY : basY).push(t.ys[i]);
    if (hautY.length < 5 || basY.length < 5) continue;

    solides.push({
      ...t, r2, r3, med,
      hautN: hautY.length, basN: basY.length,
      hautY: moy(hautY), basY: moy(basY),
      force: Math.abs(t.r),
    });
  }

  // Un même couple peut ressortir en même jour ET en décalé : on ne garde que
  // la version la plus forte, sinon la page répète deux fois la même idée.
  // Deux habitudes cochées dans la même séance (pompes et abdos) sont
  // fortement liées sans rien apprendre de neuf. On ne les cache pas — elles
  // disent quand même quelque chose — mais elles passent APRÈS les liens qui
  // traversent deux mondes différents (sommeil et travail, prière et humeur),
  // sinon les six premières cartes ne parlent que d'elles.
  const duo = (l) => (l.X.id.startsWith("hab_") && l.Y.id.startsWith("hab_")) ? 1 : 0;
  const parCouple = new Map();
  for (const l of solides.sort((a, b) => (duo(a) - duo(b)) || (b.force - a.force))) {
    const cle = [l.X.id, l.Y.id].sort().join("|");
    if (!parCouple.has(cle)) parCouple.set(cle, l);
  }
  return { liens: [...parCouple.values()].slice(0, LIENS_MAX_CARTES), testes: essais, candidats: m };
}

