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
import { trouverLiens, pearson, pDeR, sansTendance } from "../src/stats.js";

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
const variable = (id, fn) => {
  const vals = {};
  JOURS.forEach((d, i) => { const v = fn(i); if (v != null) vals[d] = v; });
  return { id, label: id, unite: "", fmt: (v) => String(Math.round(v * 10) / 10), vals, famille: id, contient: [] };
};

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

console.log(echecs ? `\n✗ ${echecs} test(s) en échec` : "\n✓ tout passe");
process.exit(echecs ? 1 : 0);
