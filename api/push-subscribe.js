// L'inscription d'un appareil aux notifications.
//
// Le navigateur produit un « abonnement » — une adresse chez Apple ou Google,
// plus deux clés — et nous le gardons pour pouvoir lui envoyer quelque chose
// plus tard. C'est le serveur qui écrit, jamais l'application : le document
// `push` est réécrit en entier à chaque fois (comme tous les documents ici),
// et deux onglets qui s'inscrivent en même temps s'effaceraient l'un
// l'autre. Un seul écrivain, pas de course.
//
//   POST /api/push-subscribe    { subscription, appareil }
//   POST /api/push-subscribe    { retirer: "<endpoint>" }
//
// Pas de jeton ici, délibérément : s'inscrire ne révèle rien et ne peut rien
// casser. Au pire quelqu'un inscrit SON téléphone et reçoit les douaas de
// Nour — ce qui lui apprend seulement ce qu'il a déjà pu lire dans la base,
// ouverte en lecture tant qu'il n'y a pas d'authentification. Exiger un
// jeton ici obligerait à le mettre dans le code du navigateur, donc à le
// publier : ce serait un cadenas dont la clé est scotchée dessus.

import { docUrl, fromFs, toFs } from "./_rappel-texte.js";

export default async function handler(req, res) {
  const dire = (code, obj) => {
    res.statusCode = code;
    if (res.setHeader) res.setHeader("Content-Type", "application/json; charset=utf-8");
    return res.end(JSON.stringify(obj));
  };

  if (req.method !== "POST") return dire(405, { ok: false, message: "POST uniquement." });

  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
  if (!body || typeof body !== "object") return dire(400, { ok: false, message: "Corps illisible." });

  const sub = body.subscription;
  const retirer = body.retirer;
  if (!retirer && (!sub || typeof sub.endpoint !== "string"))
    return dire(400, { ok: false, message: "Abonnement absent ou invalide." });

  try {
    let doc = {};
    const got = await fetch(docUrl("push"));
    if (got.ok) doc = fromFs((await got.json()).fields?.v) || {};
    else if (got.status !== 404) return dire(502, { ok: false, message: "Lecture refusée." });

    const subs = Array.isArray(doc.subs) ? doc.subs : [];
    const cible = retirer || sub.endpoint;
    const restants = subs.filter(s => s && s.endpoint !== cible);

    if (!retirer) {
      restants.push({
        endpoint: sub.endpoint,
        keys: { p256dh: sub.keys?.p256dh || "", auth: sub.keys?.auth || "" },
        appareil: String(body.appareil || "").slice(0, 120),
        depuis: new Date().toISOString(),
      });
    }

    doc.subs = restants;
    const put = await fetch(docUrl("push"), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { v: toFs(doc) } }),
    });
    if (!put.ok) return dire(502, { ok: false, message: "Écriture refusée." });

    return dire(200, { ok: true, appareils: restants.length });
  } catch (e) {
    return dire(502, { ok: false, message: String(e?.message || e) });
  }
}
