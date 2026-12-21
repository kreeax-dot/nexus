// L'envoi des notifications. Appelé par un planificateur, jamais par
// l'application.
//
//   GET /api/push?auto=1           décide du créneau d'après l'heure de Paris
//   GET /api/push?slot=matin|soir  force un créneau
//   GET /api/push?test=1           envoie tout de suite (en-tête x-growth-token)
//
// POURQUOI CETTE ADRESSE EST OUVERTE. Elle n'a pas de jeton, sauf pour
// `test`. Deux garde-fous la rendent inoffensive : elle ne peut envoyer
// qu'aux appareils déjà inscrits (donc à Nour), et elle n'envoie qu'UNE
// FOIS PAR JOUR ET PAR CRÉNEAU — le deuxième appel ne fait rien. Quelqu'un
// qui la découvrirait ne pourrait donc que déclencher, à l'heure prévue, la
// notification qui allait partir de toute façon. Un jeton ici obligerait à le
// confier à GitHub Actions en plus de Vercel, soit un secret de plus à poser
// et à perdre, pour empêcher quelque chose qui n'est pas une nuisance.
//
// LE DÉDOUBLONNAGE EST CE QUI PERMET DEUX PLANIFICATEURS. Vercel déclenche à
// heure fixe mais avec jusqu'à une heure de retard sur le plan gratuit, et
// décale d'une heure l'été puisque ses horaires sont en UTC. GitHub Actions
// passe tous les quarts d'heure et vise l'heure de Paris, donc tombe juste,
// mais s'endort si le dépôt reste inactif soixante jours. Les deux tirent sur
// la même adresse : le premier qui arrive envoie, l'autre ne fait rien.

// `web-push` est un module CommonJS : il n'expose pas d'export par défaut
// au sens des modules ES, donc `import webpush from "web-push"` échoue au
// chargement. L'import d'espace de noms, lui, fonctionne — et il reste
// STATIQUE, ce qui compte : Vercel lit les imports pour savoir quoi
// embarquer dans la fonction. Un `createRequire` marchait en local et
// donnait « Cannot find module 'web-push' » une fois déployé, parce que
// l'analyseur ne voyait pas la dépendance.
import * as webpush from "web-push";
import { docUrl, fromFs, toFs, jourParis, minutesParis, texteRappel, rappelsTaches, lire } from "./_rappel-texte.js";

// Publique par conception : elle part dans le navigateur de toute façon.
const VAPID_PUBLIC = "BK_F-5ggRcSXatpsMNKTrQzIxX-i3caBf4QhEb9YvllG5OrcXezvd19l4W_Pz_VMjzRQzJ1Oq3oCAtDLhCJWSEo";

// Les deux créneaux, en minutes depuis minuit, heure de Paris. La fenêtre
// (20 min) sert à `auto` : un planificateur qui passe tous les quarts
// d'heure doit tomber dedans sans jamais la manquer, et sans la toucher
// deux fois — ce dont le dédoublonnage se charge de toute façon.
const CRENEAUX = [
  { slot: "matin", debut: 7 * 60 + 30, fin: 7 * 60 + 50 },
  { slot: "soir",  debut: 21 * 60 + 30, fin: 21 * 60 + 50 },
];

export default async function handler(req, res) {
  const dire = (code, obj) => {
    res.statusCode = code;
    if (res.setHeader) res.setHeader("Content-Type", "application/json; charset=utf-8");
    return res.end(JSON.stringify(obj));
  };

  const prive = process.env.VAPID_PRIVATE_KEY;
  if (!prive) return dire(503, { ok: false, message: "VAPID_PRIVATE_KEY absente du serveur." });

  const url = new URL(req.url, "http://x");
  const test = url.searchParams.get("test") === "1";
  const auto = url.searchParams.get("auto") === "1";
  let slot = (url.searchParams.get("slot") || "").toLowerCase();

  if (test) {
    const attendu = process.env.HEALTH_TOKEN;
    if (!attendu || req.headers["x-growth-token"] !== attendu)
      return dire(401, { ok: false, message: "Jeton refusé." });
    if (slot !== "soir") slot = "matin";
  } else if (auto) {
    // Hors créneau on ne s'arrête PLUS : les rappels posés sur une tâche
    // peuvent tomber à n'importe quelle heure, et c'est le même passage du
    // planificateur qui les porte.
    const m = minutesParis();
    const c = CRENEAUX.find(c => m >= c.debut && m < c.fin);
    slot = c ? c.slot : "";
  } else if (slot !== "matin" && slot !== "soir") {
    return dire(400, { ok: false, message: "Préciser slot=matin|soir, auto=1 ou test=1." });
  }

  const jour = jourParis(0);

  try {
    let doc = {};
    const got = await fetch(docUrl("push"));
    if (got.ok) doc = fromFs((await got.json()).fields?.v) || {};
    else if (got.status !== 404) return dire(502, { ok: false, message: "Lecture refusée." });

    const subs = Array.isArray(doc.subs) ? doc.subs.filter(s => s && s.endpoint) : [];
    if (!subs.length) return dire(200, { ok: true, envoye: 0, message: "Aucun appareil inscrit." });

    const envoyes = doc.envoyes && typeof doc.envoyes === "object" ? doc.envoyes : {};

    // Ce qui part pendant ce passage. Chaque envoi porte une clé : le créneau
    // (« matin », « soir ») ou la tâche (« t:<id> »). C'est elle qui sert au
    // dédoublonnage, donc deux planificateurs peuvent tirer sur cette adresse
    // sans jamais envoyer deux fois la même chose.
    const envois = [];
    if (slot) envois.push({ cle: slot, ...(await texteRappel(slot)), tag: `growth-${slot}` });
    if (auto) {
      const taches = await lire("tasks");
      for (const r of rappelsTaches(taches, minutesParis(), jour))
        envois.push({ ...r, tag: `growth-${r.cle}` });
    }

    const aEnvoyer = envois.filter(e => test || !(envoyes[jour] || {})[e.cle]);
    if (!aEnvoyer.length)
      return dire(200, { ok: true, envoye: 0, message: envois.length ? "Déjà envoyé." : "Rien à envoyer." });

    webpush.setVapidDetails("https://nexus-sigma-ochre.vercel.app", VAPID_PUBLIC, prive);

    // Une notification a un corps court : ce qui dépasse est coupé par iOS de
    // toute façon, et une notification qu'on ne peut pas lire d'un coup d'œil
    // est une notification qu'on balaie sans la lire.
    let ok = 0;
    const morts = [];
    const partis = [];
    for (const e of aEnvoyer) {
      const charge = JSON.stringify({
        titre: e.titre,
        corps: e.corps.length > 400 ? e.corps.slice(0, 397) + "…" : e.corps,
        tag: e.tag,
        url: "/",
      });
      let unOk = false;
      for (const s of subs) {
        if (morts.includes(s.endpoint)) continue;
        try {
          await webpush.sendNotification(
            { endpoint: s.endpoint, keys: s.keys },
            charge,
            { TTL: 3 * 3600 },   // périmé après trois heures : un rappel du matin
          );                     // reçu le soir ne rappelle plus rien.
          ok++; unOk = true;
        } catch (err) {
          // 404 / 410 : l'appareil a désinstallé l'application ou le navigateur
          // a renouvelé son abonnement. On le retire plutôt que de retenter tous
          // les jours jusqu'à la fin des temps.
          if (err?.statusCode === 404 || err?.statusCode === 410) morts.push(s.endpoint);
        }
      }
      if (unOk) partis.push(e.cle);
    }

    // On n'écrit qu'une fois, à la fin : une écriture par appareil
    // multiplierait les occasions d'écraser le document.
    const nouveau = { ...doc };
    if (morts.length) nouveau.subs = subs.filter(s => !morts.includes(s.endpoint));
    if (partis.length && !test) {
      // On ne garde que les sept derniers jours : ce document sert à ne pas
      // envoyer deux fois, pas à tenir un journal.
      const recents = Object.keys(envoyes).sort().slice(-7);
      const taille = {};
      for (const j of recents) taille[j] = envoyes[j];
      taille[jour] = { ...(taille[jour] || {}) };
      for (const cle of partis) taille[jour][cle] = true;
      nouveau.envoyes = taille;
    }
    if (morts.length || (partis.length && !test)) {
      await fetch(docUrl("push"), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fields: { v: toFs(nouveau) } }),
      });
    }

    return dire(200, { ok: true, slot: slot || null, jour, envoye: ok, cles: partis, retires: morts.length });
  } catch (e) {
    return dire(502, { ok: false, message: String(e?.message || e) });
  }
}
