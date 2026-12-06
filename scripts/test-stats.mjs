#!/usr/bin/env node
/**
 * Tests du moteur d'associations (src/stats.js).
 *
 *   node scripts/test-stats.mjs
 *
 * Pourquoi ces tests existent : une page qui affiche « ton sommeil va avec
 * ton travail » est crue sur parole. Si le filtre est mal posé, elle affiche
 * des liens inventés exactement de la même façon — rien à l'écran ne permet
 * de s'en apercevoir. Les quatre cas ci-dessous vérifient donc les deux
 * sens : qu'un vrai lien est trouvé, ET qu'un faux lien est rejeté.
 *
 * Le générateur aléatoire est à graine fixe : un test qui passe une fois sur
 * deux ne sert à rien.
 */
import { trouverLiens, croiser, partielle, coupe, comparerPeriodes, RECAP_MIN_JOURS,
         pearson, pDeR, sansTendance } from "../src/stats.js";

// Mulberry32 — court, correct, et surtout reproductible.
const rng = (graine) => () => {
  graine |= 0; graine = (graine + 0x6D2B79F5) | 0;
  let t = Math.imul(graine ^ (graine >>> 15), 1 | graine);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const normale = (r) => { let s = 0; for (let i = 0; i < 6; i++) s += r(); return s - 3; };

const JOURS = Array.from({ length: 140 }, (_, i) => `j${String(i).padStart(3, "0")}`);
const veille = (d) => `j${String(Number(d.slice(1)) - 1).padStart(3, "0")}`;
const variable = (id, fn, monde = "corps") => {
  const vals = {};
  JOURS.forEach((d, i) => { const v = fn(i); if (v != null) vals[d] = v; });
  return { id, label: id, unite: "", fmt: (v) => String(Math.round(v * 10) / 10),
           vals, monde, famille: id, contient: [] };
};
const serie = (fn) => Object.fromEntries(JOURS.map((d, i) => [d, fn(i)]));

let echecs = 0;
const verifie = (nom, ok, detail = "") => {
  console.log(`${ok ? "  ✓" : "  ✗"} ${nom}${detail ? "  — " + detail : ""}`);
  if (!ok) echecs++;
};
const lien = (res, a, b) => res.liens.find(l =>
  (l.X.id === a && l.Y.id === b) || (l.X.id === b && l.Y.id === a));

// ── 1. Un vrai lien est trouvé ───────────────────────────────────────────────
{
  let r = rng(1);
  const x = JOURS.map(() => normale(r) * 2 + 7);
  const vars = [
    variable("sommeil", i => x[i]),
    variable("travail", i => 40 * x[i] + normale(r) * 45),
    variable("bruit1",  () => normale(r)),
    variable("bruit2",  () => normale(r)),
  ];
  const res = trouverLiens(vars, JOURS, veille);
  const l = lien(res, "sommeil", "travail");
  verifie("un lien fort planté est retrouvé", !!l, l ? `r = ${l.r.toFixed(2)}` : "non trouvé");
  verifie("la coupe à la médiane sépare bien les deux groupes",
    !!l && l.hautY > l.basY, l ? `${Math.round(l.hautY)} vs ${Math.round(l.basY)}` : "");
}

// ── 2. Du bruit pur ne produit (presque) rien ────────────────────────────────
// C'est LE test qui compte. 24 variables indépendantes = 276 paires même jour
// plus 552 décalées : sans correction pour tests multiples, on attend une
// quarantaine de faux liens à 5 %. Avec, on doit tomber à zéro ou presque.
{
  // 60 jours, pas 140 : sur une fenêtre courte, le hasard franchit souvent le
  // seuil de r, et c'est bien le but — il faut que la correction ait quelque
  // chose à rejeter, sinon le test ne prouve rien.
  const COURT = JOURS.slice(0, 60);
  const r = rng(7);
  const vars = Array.from({ length: 24 }, (_, k) => {
    const vals = {}; COURT.forEach(d => { vals[d] = normale(r); });
    return { id: "b" + k, label: "b" + k, fmt: String, vals, famille: "b" + k, contient: [] };
  });
  const res = trouverLiens(vars, COURT, veille);
  verifie("du bruit pur est bien croisé en nombre (sinon le test ne prouve rien)",
    res.testes > 500, `${res.testes} croisements`);
  verifie("…et aucun ne survit aux filtres",
    res.liens.length === 0, `${res.liens.length} retenu(s)`);
}

// ── 3. Une tendance commune ne suffit pas ────────────────────────────────────
// Deux séries qui montent toutes les deux au fil des mois sont corrélées à
// plus de 0,9 sans avoir le moindre rapport. C'est le piège classique.
{
  const r = rng(13);
  const vars = [
    variable("poids",   i => 100 - i * 0.2 + normale(r) * 0.8),
    variable("abonnes", i => 500 + i * 9 + normale(r) * 35),
    variable("bruit",   () => normale(r)),
  ];
  const brut = pearson(JOURS.map((_, i) => 100 - i * 0.2), JOURS.map((_, i) => 500 + i * 9));
  const res = trouverLiens(vars, JOURS, veille);
  verifie("deux tendances parallèles sont rejetées",
    !lien(res, "poids", "abonnes"), `r brut = ${brut.toFixed(2)} avant filtre`);
}

// ── 4. Un seul jour extrême ne crée pas un lien ──────────────────────────────
{
  const r = rng(21);
  const xs = JOURS.map(() => normale(r));
  const ys = JOURS.map(() => normale(r));
  xs[70] = 14; ys[70] = 14;              // la journée aberrante, à elle seule
  const vars = [
    variable("a", i => xs[i]),
    variable("b", i => ys[i]),
    variable("c", () => normale(r)),
  ];
  const res = trouverLiens(vars, JOURS, veille);
  verifie("un lien porté par un seul jour est rejeté",
    !lien(res, "a", "b"), `r brut = ${pearson(xs, ys).toFixed(2)}`);
}

// ── 5. Un lien décalé est trouvé, et marqué comme tel ────────────────────────
{
  const r = rng(33);
  const x = JOURS.map(() => normale(r) * 2 + 7);
  const vars = [
    variable("veilleX", i => x[i]),
    variable("lendemainY", i => (i === 0 ? null : 30 * x[i - 1] + normale(r) * 35)),
    variable("bruit", () => normale(r)),
  ];
  const res = trouverLiens(vars, JOURS, veille);
  const l = lien(res, "veilleX", "lendemainY");
  verifie("un lien de la veille vers le lendemain est trouvé", !!l, l ? `r = ${l.r.toFixed(2)}` : "non trouvé");
  verifie("et il est marqué décalé", !!l && l.decale === true);
}

// ── 6. Les garde-fous élémentaires ───────────────────────────────────────────
{
  verifie("pDeR décroît quand n monte", pDeR(0.4, 30) > pDeR(0.4, 120));
  verifie("une corrélation parfaite donne r = 1", Math.abs(pearson([1,2,3,4], [2,4,6,8]) - 1) < 1e-9);
  verifie("une série constante donne r = 0", pearson([1,1,1,1], [1,2,3,4]) === 0);
  const st = sansTendance([0,1,2,3,4], [10,20,30,40,50]);
  verifie("sansTendance aplatit une droite parfaite", st.every(v => Math.abs(v - st[0]) < 1e-9));
  verifie("moins de 25 jours communs = rien",
    trouverLiens([
      { id:"x", label:"x", fmt:String, vals:Object.fromEntries(JOURS.slice(0,20).map((d,i)=>[d,i])), famille:"x", contient:[] },
      { id:"y", label:"y", fmt:String, vals:Object.fromEntries(JOURS.slice(0,20).map((d,i)=>[d,i*2])), famille:"y", contient:[] },
    ], JOURS, veille).liens.length === 0);
}

// ── 7. L'EFFET « BONNE JOURNÉE » EST NEUTRALISÉ ───────────────────────
// Le test le plus important de ce fichier, et celui que Nour a demandé avec
// ses mots : les jours où il est lancé, il coche tout, donc TOUT est corrélé
// avec tout. Ici, deux choses qu'il décide, qui ne s'influencent pas du tout,
// mais qui suivent la même journée. Le lien est statistiquement impeccable et
// n'apprend rien.
{
  const r = rng(77);
  const jour = JOURS.map(() => normale(r));
  const A = JOURS.map((_, i) => jour[i] + normale(r) * 0.9);
  const B = JOURS.map((_, i) => jour[i] + normale(r) * 0.9);

  // D'abord la preuve que la paire EST solide : les mêmes deux séries,
  // déclarées dans deux mondes différents, passent les trois premiers
  // filtres sans difficulté. Sans cette vérification, les deux suivantes ne
  // prouveraient rien — un lien absent pour une autre raison donnerait le
  // même résultat.
  const commeMondes = trouverLiens([
    variable("x", i => A[i], "conduite"),
    variable("y", i => B[i], "corps"),
    variable("bruit", () => normale(r), "argent"),
  ], JOURS, veille, { controle: serie(i => jour[i]) });
  const lm = lien(commeMondes, "x", "y");
  verifie("la paire est bel et bien solide quand elle traverse deux mondes",
    !!lm, lm ? `r = ${lm.r.toFixed(2)}` : "aucun");

  // Deux conduites et AUCUNE série de contrôle : la machine n'a pas les
  // moyens de distinguer le lien de l'effet « bon jour », donc elle se
  // tait. Elle échoue fermée, pas ouverte : afficher par défaut serait
  // afficher exactement ce qu'on cherche à écarter.
  const vars = [
    variable("travail", i => A[i], "conduite"),
    variable("sport",   i => B[i], "conduite"),
    variable("bruit",   () => normale(r), "corps"),
  ];
  verifie("sans s\u00e9rie de contr\u00f4le, deux conduites ne sont jamais li\u00e9es",
    !lien(trouverLiens(vars, JOURS, veille), "travail", "sport"));

  // Et avec le contrôle, le lien tombe parce qu'il n'était QUE la journée.
  const avec = trouverLiens(vars, JOURS, veille, { controle: serie(i => jour[i]) });
  const lAvec = lien(avec, "travail", "sport");
  verifie("neutralis\u00e9e, la journ\u00e9e commune ne fabrique plus de lien", !lAvec,
    lAvec ? `encore l\u00e0 : rp = ${lAvec.rp?.toFixed(2)}` : "");
}

// ── 8. …mais un vrai lien entre deux conduites survit ───────────────────
// Le contraire du test 7, et il est indispensable : un filtre qui jette tout
// passerait le test 7 sans rien valoir. Ici le lien existe POUR DE VRAI en
// plus de la journée commune, donc il doit rester.
{
  const r = rng(91);
  const jour = JOURS.map(() => normale(r));
  const a = JOURS.map((_, i) => jour[i] + normale(r) * 0.9);
  const vars = [
    variable("priere", i => a[i], "conduite"),
    variable("lecture", i => jour[i] * 0.5 + a[i] * 1.6 + normale(r) * 0.5, "conduite"),
    variable("bruit", () => normale(r), "corps"),
  ];
  const res = trouverLiens(vars, JOURS, veille, { controle: serie(i => jour[i]) });
  const l = lien(res, "priere", "lecture");
  verifie("un vrai lien entre deux conduites r\u00e9siste \u00e0 la neutralisation", !!l,
    l ? `r = ${l.r.toFixed(2)}, rp = ${l.rp.toFixed(2)}` : "jet\u00e9 \u00e0 tort");
}

// ── 9. Un lien qui traverse deux mondes n'est pas jeté, il est commenté ────
// Le score du jour est souvent un MAILLON entre une conduite et le corps
// (je me lève tôt → je coche plus → je dors mieux) et non un facteur caché.
// Neutraliser un maillon efface un lien réel : pour les paires qui traversent
// deux mondes on calcule donc la partielle et on la DIT, sans filtrer.
{
  const r = rng(55);
  const jour = JOURS.map(() => normale(r));
  const vars = [
    variable("habitude", i => jour[i] + normale(r) * 0.9, "conduite"),
    variable("sommeil",  i => jour[i] + normale(r) * 0.9, "corps"),
    variable("bruit",    () => normale(r), "argent"),
  ];
  const res = trouverLiens(vars, JOURS, veille, { controle: serie(i => jour[i]) });
  const l = lien(res, "habitude", "sommeil");
  verifie("un lien conduite \u00d7 corps n'est pas jet\u00e9 par la neutralisation", !!l);
  verifie("et la carte sait dire qu'il s'efface une fois la journ\u00e9e retir\u00e9e",
    !!l && l.rp != null && Math.abs(l.rp) < 0.18, l ? `rp = ${l.rp?.toFixed(2)}` : "");
  verifie("il est marqu\u00e9 comme traversant deux mondes", !!l && l.croise === true);
}

// ── 10. Une question posée à la main ─────────────────────────────────
// `croiser` ne filtre rien — c'est voulu : quand on choisit soi-même la paire,
// il n'y a qu'un test, donc pas de pénalité pour tests multiples à appliquer.
{
  const r = rng(13);
  const x = JOURS.map(() => normale(r) * 2 + 7);
  const X = variable("sommeil", i => (i < 100 ? x[i] : null), "corps");
  const Y = variable("humeur", i => (i < 100 ? x[i] * 0.5 + normale(r) * 1.6 : null), "ressenti");
  const c = croiser(X, Y, JOURS, veille, {});
  verifie("croiser rend un r\u00e9sultat et les deux sens de lecture",
    c.assez && c.sens1 && c.sens2, `n = ${c.n}, r = ${c.r.toFixed(2)}`);
  verifie("les deux sens pointent dans la m\u00eame direction",
    c.sens1.hautY > c.sens1.basY && c.sens2.hautY > c.sens2.basY);
  verifie("trop peu de jours communs : croiser le dit au lieu de r\u00e9pondre",
    croiser(variable("a", i => (i < 6 ? i : null)), variable("b", i => (i < 6 ? i * 2 : null)),
            JOURS, veille, {}).assez === false);
}

// ── 11. Les garde-fous du nouveau calcul ────────────────────────────
{
  // Si Z explique entièrement X et Y, il ne reste rien à mesurer.
  verifie("partielle refuse de r\u00e9pondre quand le contr\u00f4le explique tout",
    partielle(1, 1, 1) === null);
  verifie("partielle = r quand le contr\u00f4le n'explique rien",
    Math.abs(partielle(0.5, 0, 0) - 0.5) < 1e-12);
  // Une mesure binaire dont la médiane vaut 1 : couper « > médiane » ne
  // gardait personne et la carte disparaissait sans un mot. On coupe à 0,5.
  const b = coupe([1,1,1,0,0], [10,10,10,2,2], true);
  verifie("une binaire majoritairement faite se coupe quand m\u00eame en deux",
    !!b && b.hautN === 3 && b.basN === 2, b ? `${b.hautN} / ${b.basN}` : "null");
  verifie("et sans le drapeau binaire elle ne se couperait pas",
    coupe([1,1,1,0,0], [10,10,10,2,2], false) === null);
}

// ── 12. LE RÉCAP : COMPARER DEUX PÉRIODES ────────────────────────────
// Ce qui se voit à l'écran, ce n'est pas le chiffre : c'est la flèche et sa
// couleur. Une flèche du mauvais côté est pire que pas de flèche du tout.
{
  const m = (id, val, n, sens, extra = {}) =>
    ({ id, label: id, monde: "corps", sens, val, n, fmt: (v) => String(v), ...extra });

  const r = comparerPeriodes(
    [m("sommeil", 7.5, 7, 1), m("tension", 3.0, 7, -1), m("pas", 8200, 7, 1),
     m("lever", 8.0, 7, 0), m("deep", 40, 7, 1), m("neuf", 5, 7, 1)],
    [m("sommeil", 6.5, 7, 1), m("tension", 4.5, 7, -1), m("pas", 8100, 7, 1),
     m("lever", 7.0, 7, 0), m("deep", 0, 7, 1)]);
  const L = (id) => r.lignes.find(l => l.id === id);

  verifie("dormir plus est compt\u00e9 comme un progr\u00e8s", L("sommeil").mieux === true);
  // Le piège : la tension BAISSE, et c'est exactement ce qu'on veut.
  verifie("une tension qui baisse est un progr\u00e8s, pas un recul",
    L("tension").mieux === true && L("tension").delta < 0);
  verifie("une mesure qu'on ne juge pas n'a ni progr\u00e8s ni recul", L("lever").mieux === null);
  verifie("+1 % n'est pas un mouvement",
    !r.hausses.some(l => l.id === "pas") && !r.baisses.some(l => l.id === "pas"));
  verifie("passer de z\u00e9ro \u00e0 quelque chose est le plus gros mouvement",
    r.hausses[0]?.id === "deep" && r.hausses[0].depuisZero === true);
  verifie("une mesure absente avant n'est pas comparable", L("neuf").comparable === false);

  // Trop peu de jours d'un côté : une nuit contre trente ne se compare pas.
  const peu = comparerPeriodes([m("sommeil", 9, 1, 1)], [m("sommeil", 6, 30, 1)]);
  verifie(`moins de ${RECAP_MIN_JOURS} jours d'un c\u00f4t\u00e9 : aucune comparaison`,
    peu.lignes[0].comparable === false && peu.hausses.length === 0);

  // L'ordre : le plus gros mouvement en premier, toutes unités confondues.
  const ordre = comparerPeriodes(
    [m("a", 11, 7, 1), m("b", 20, 7, 1)],
    [m("a", 10, 7, 1), m("b", 10, 7, 1)]);
  verifie("les mouvements sont class\u00e9s par ampleur relative, pas absolue",
    ordre.hausses[0].id === "b", ordre.hausses.map(l => l.id).join(" > "));
}

console.log(echecs ? `\n✗ ${echecs} test(s) en échec` : "\n✓ tout passe");
process.exit(echecs ? 1 : 0);
