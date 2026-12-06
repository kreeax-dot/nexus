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
// Le seuil de la corrélation PARTIELLE — celle qui reste une fois retirée la
// qualité générale de la journée. Il est plus bas que LIENS_R_MIN : on ne
// demande pas au lien d'être aussi visible après neutralisation, on demande
// seulement qu'il ne disparaisse pas.
export const LIENS_RP_MIN     = 0.18;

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
// ── NEUTRALISER L'EFFET « BONNE JOURNÉE » ────────────────────────────────────
// Le piège numéro un de ce genre de moteur, et celui que Nour a vu tout seul :
// les jours où il est lancé, il coche TOUT. Donc toutes ses habitudes sont
// corrélées entre elles, et avec tous les scores, sans qu'aucune n'agisse sur
// l'autre. Un seul facteur caché — « c'était un bon jour » — fabrique des
// centaines de liens vrais et creux.
//
// La corrélation partielle répond exactement à ça : elle mesure ce qui reste
// entre X et Y quand on a retiré de chacun ce que Z (ici le score du jour)
// explique déjà. Si le lien n'est que l'effet « bon jour », il tombe à zéro.
//
//   r(X,Y|Z) = (rxy − rxz·ryz) / √((1−rxz²)(1−ryz²))
export const partielle = (rxy, rxz, ryz) => {
  const den = Math.sqrt(Math.max(0, 1 - rxz * rxz) * Math.max(0, 1 - ryz * ryz));
  if (!(den > 1e-9)) return null;        // Z explique tout : rien à neutraliser
  return Math.max(-1, Math.min(1, (rxy - rxz * ryz) / den));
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

// Couper X en deux et comparer la moyenne de Y des deux côtés. « Les jours où
// j'ai dormi plus de 7 h 18 » se comprend sans savoir ce qu'est un coefficient
// de corrélation ; r = 0,7, non.
// Pour une mesure qui ne vaut que 0 ou 1 (une habitude), la médiane peut
// tomber sur 1 — et « plus grand que 1 » ne garde personne. On coupe donc à
// 0,5 : fait / pas fait.
export const coupe = (xs, ys, binaire = false) => {
  const med = binaire ? 0.5 : mediane(xs);
  const haut = [], bas = [];
  for (let i = 0; i < xs.length; i++) (xs[i] > med ? haut : bas).push(ys[i]);
  if (!haut.length || !bas.length) return null;
  return { med, hautN: haut.length, basN: bas.length, hautY: moy(haut), basY: moy(bas) };
};

// ─── LE CROISEMENT ────────────────────────────────────────────────
// `veilleDe` est injecté : ce fichier ne connaît rien aux dates, il ne sait
// que demander « quelle est la clé de la veille de ce jour ». C'est ce qui
// permet de le tester avec des jours numérotés 0, 1, 2…
//
// `opts.controle` est une série « jour → nombre » : le score global de la
// journée. Elle ne sert pas à être croisée, elle sert à être RETIRÉE — voir
// `partielle` plus haut.
export function trouverLiens(vars, jours, veilleDe, opts = {}) {
  const ctrl = opts.controle || null;
  const index = {}; jours.forEach((d, i) => { index[d] = i; });
  const lies = (a, b) => a.famille === b.famille
    || (a.contient || []).includes(b.id) || (b.contient || []).includes(a.id);

  const brut = [];
  // On compte TOUS les croisements tentés, pas seulement ceux qui passent le
  // seuil : c'est ce nombre-là qu'il faut dire à l'écran, parce que c'est lui
  // qui explique pourquoi la correction est nécessaire.
  let essais = 0;
  const essai = (X, Y, decale) => {
    const xs = [], ys = [], ts = [], zs = [];
    // Le contrôle est pris le jour de X : c'est la journée dont on veut
    // retirer la « qualité générale », puisque c'est elle qui est soupçonnée
    // d'avoir fait cocher X. En même jour, c'est la même journée des deux
    // côtés de toute façon.
    let zComplet = !!ctrl;
    for (const d of jours) {
      const dx = decale ? veilleDe(d) : d;
      const vx = X.vals[dx], vy = Y.vals[d];
      if (vx == null || vy == null) continue;
      xs.push(vx); ys.push(vy); ts.push(index[d]);
      const vz = ctrl ? ctrl[dx] : null;
      if (vz == null) zComplet = false;
      zs.push(vz);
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
    brut.push({ X, Y, decale, xs, ys, ts, zs: zComplet ? zs : null, n, r, p: pDeR(r, n) });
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

    // 3. sans l'effet « bonne journée ».
    //
    // On ne neutralise pas un score par lui-même : retirer le score du jour
    // d'une paire qui contient déjà un score ne laisserait rien.
    const neutralisable = !!t.zs && t.X.famille !== "score" && t.Y.famille !== "score";
    let rp = null;
    if (neutralisable) {
      rp = partielle(t.r, pearson(t.xs, t.zs), pearson(t.ys, t.zs));
    }
    // Pour une paire dont les DEUX côtés sont des choses que Nour décide de
    // faire (deux habitudes, une habitude et le travail profond…), la
    // neutralisation est OBLIGATOIRE : sans elle on n'affiche que l'effet
    // « ce jour-là j'étais lancé », dit quinze fois.
    // Pour une paire qui traverse deux mondes (une habitude et le sommeil,
    // une note du soir et les pas), on calcule quand même la partielle et on
    // la DIT sur la carte, mais on ne jette pas : le score du jour est là
    // très souvent un maillon de la chaîne, pas un facteur caché, et
    // neutraliser un maillon efface un lien réel.
    const memeMonde = !!t.X.monde && t.X.monde === t.Y.monde;
    if (memeMonde && t.X.monde === "conduite") {
      if (rp == null || Math.sign(rp) !== Math.sign(t.r)
          || Math.abs(rp) < LIENS_RP_MIN || pDeR(rp, t.n - 1) > 0.10) continue;
    }

    // Présentation : on coupe X à sa médiane et on compare la moyenne de Y
    // des deux côtés.
    const c = coupe(t.xs, t.ys, !!t.X.binaire);
    if (!c || c.hautN < 5 || c.basN < 5) continue;

    solides.push({
      ...t, r2, r3, rp, neutralisable, ...c,
      force: Math.abs(t.r),
      croise: !memeMonde,
    });
  }

  // Un même couple peut ressortir en même jour ET en décalé : on ne garde que
  // la version la plus forte, sinon la page répète deux fois la même idée.
  //
  // L'ORDRE compte autant que le filtre. Un lien qui traverse deux mondes
  // (le sommeil et l'humeur, la prière et le travail) apprend quelque chose
  // qu'on ne pouvait pas deviner. Deux habitudes cochées dans la même séance,
  // non : c'est la même séance. Les premiers passent donc devant, et les
  // dernières ferment la marche sans être cachées.
  const rang = (l) => {
    if (l.X.id.startsWith("hab_") && l.Y.id.startsWith("hab_")) return 2;
    return l.croise ? 0 : 1;
  };
  const parCouple = new Map();
  for (const l of solides.sort((a, b) => (rang(a) - rang(b)) || (b.force - a.force))) {
    const cle = [l.X.id, l.Y.id].sort().join("|");
    if (!parCouple.has(cle)) parCouple.set(cle, l);
  }
  return { liens: [...parCouple.values()].slice(0, LIENS_MAX_CARTES), testes: essais, candidats: m };
}

// ─── UNE SEULE QUESTION, POSÉE À LA MAIN ───────────────────────────────
// `trouverLiens` explore à l'aveugle : huit cents croisements, donc une
// correction sévère, donc un seuil élevé et peu de cartes. C'est la bonne
// manière de CHERCHER.
//
// Mais quand on choisit soi-même les deux mesures — « mon humeur et mon
// sommeil » — il n'y a plus qu'UN test. La pénalité pour tests multiples
// n'existe que parce que la machine en a fait huit cents : elle ne s'applique
// pas ici. C'est pour ça que cette fonction ne filtre rien et rend tout, y
// compris « on ne voit rien », qui est une réponse.
//
// Elle rend les DEUX sens de lecture, parce que c'est ainsi qu'on y pense :
// « les jours où j'ai bien dormi, mon humeur était… » et « les jours où mon
// humeur était bonne, j'avais dormi… ». C'est la même statistique vue des
// deux bouts, et la seconde formulation est souvent la plus parlante.
export const CROISE_MIN_JOURS = 12;

export function croiser(X, Y, jours, veilleDe, opts = {}) {
  const decale = !!opts.decale;
  const ctrl = opts.controle || null;
  const xs = [], ys = [], zs = [];
  let zComplet = !!ctrl;
  for (const d of jours) {
    const dx = decale ? veilleDe(d) : d;
    const vx = X.vals[dx], vy = Y.vals[d];
    if (vx == null || vy == null) continue;
    xs.push(vx); ys.push(vy);
    const vz = ctrl ? ctrl[dx] : null;
    if (vz == null) zComplet = false;
    zs.push(vz);
  }
  const n = xs.length;
  if (n < CROISE_MIN_JOURS) return { n, assez: false };
  const r = pearson(xs, ys);
  if (!isFinite(r)) return { n, assez: false };
  const neutralisable = zComplet && X.famille !== "score" && Y.famille !== "score";
  const rp = neutralisable ? partielle(r, pearson(xs, zs), pearson(ys, zs)) : null;
  // La tendance du temps : même réserve que pour l'exploration, dite au lieu
  // d'être un filtre — ici c'est Nour qui juge.
  const ts = xs.map((_, i) => i);
  const rT = pearson(sansTendance(ts, xs), sansTendance(ts, ys));
  return {
    n, assez: true, r, p: pDeR(r, n), rp, neutralisable, rT,
    xs, ys,
    sens1: coupe(xs, ys, !!X.binaire),
    sens2: coupe(ys, xs, !!Y.binaire),
  };
}

// ─── COMPARER DEUX PÉRIODES ──────────────────────────────────────────────────
// Le récap hebdomadaire et mensuel. Nour : « de manière hebdomadaire qu'il
// fasse une analyse, et chaque mois aussi, comme ça il peut comparer avec le
// mois précédent […] pour que je puisse comprendre ce qui m'apporte quoi de
// positif et ce qui m'apporte de négatif ».
//
// Ce fichier ne sait pas ce qu'est une semaine : il reçoit deux listes de
// mesures déjà agrégées et les met face à face. Tout le calendrier reste dans
// App.jsx — ici, du calcul pur, donc testable.
//
// Chaque mesure porte un `sens` : +1 quand monter est un progrès, −1 quand
// c'est descendre (la tension, l'éveil nocturne, la FC au repos, les
// dépenses), 0 quand on ne juge pas (l'heure de réveil). Sans lui, « tension
// 4,2 → 3,1 » s'afficherait comme un recul alors que c'est exactement ce
// qu'on cherche.
export const RECAP_MIN_JOURS = 3;
export const RECAP_SEUIL_REL = 0.05;

export function comparerPeriodes(maintenant, avant) {
  const prec = new Map((avant || []).map(m => [m.id, m]));

  const lignes = (maintenant || []).map(m => {
    const a = prec.get(m.id);
    const avantVal = a ? a.val : null;
    const avantN   = a ? a.n : 0;
    // Trois jours de chaque côté, au minimum. Une moyenne de sommeil sur une
    // seule nuit comparée à une moyenne sur trente ne compare rien ; l'écart
    // affiché serait un chiffre juste et un mensonge.
    const comparable = avantVal != null && m.n >= RECAP_MIN_JOURS && avantN >= RECAP_MIN_JOURS;
    const delta = comparable ? m.val - avantVal : null;

    // La variation RELATIVE est la seule façon de classer ensemble des
    // grandeurs qui n'ont rien à voir : +1 sur une note de 0 à 10 et +1000
    // pas ne se comparent qu'en pourcentage de ce qu'ils valaient.
    let rel = null, depuisZero = false;
    if (comparable) {
      if (Math.abs(avantVal) > 1e-9) rel = delta / Math.abs(avantVal);
      else if (Math.abs(m.val) > 1e-9) { rel = Infinity * Math.sign(m.val); depuisZero = true; }
      else rel = 0;
    }
    const mieux = (comparable && m.sens) ? Math.sign(delta) === Math.sign(m.sens) : null;
    return { ...m, avantVal, avantN, comparable, delta, rel, depuisZero, mieux };
  });

  // En dessous de 5 % de variation, ce n'est pas un mouvement, c'est du
  // bruit de mesure. Et une mesure qu'on ne juge pas (sens 0) n'a sa place
  // ni dans les progrès ni dans les reculs — seulement dans le tableau.
  const bougees = lignes.filter(l =>
    l.comparable && l.rel != null && l.sens !== 0 &&
    (l.depuisZero || Math.abs(l.rel) >= RECAP_SEUIL_REL));
  const parAmpleur = (a, b) => Math.abs(b.rel) - Math.abs(a.rel);

  return {
    lignes,
    hausses: bougees.filter(l => l.mieux === true).sort(parAmpleur),
    baisses: bougees.filter(l => l.mieux === false).sort(parAmpleur),
    comparables: lignes.filter(l => l.comparable).length,
  };
}
