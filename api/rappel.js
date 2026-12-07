// Le texte d'un rappel, prêt à être affiché par un raccourci iOS.
//
// Cette adresse existait avant les vraies notifications (/api/push) et reste
// utile : elle permet de LIRE le rappel sans rien installer, depuis un
// raccourci, un navigateur ou un script, et c'est elle qui sert à vérifier
// que le texte est juste quand une notification n'arrive pas.
//
//   GET /api/rappel?quand=matin|soir    en-tête x-growth-token
//
// Réponse en TEXTE BRUT, pas en JSON : à l'autre bout il y a un humain qui
// lit une notification, et chaque action ajoutée dans Raccourcis pour
// extraire un champ est une occasion de se tromper.
//
// Lecture seule. Cette adresse n'écrit RIEN, jamais.

import { texteRappel } from "./_rappel-texte.js";

export default async function handler(req, res) {
  const envoyer = (code, texte) => {
    res.statusCode = code;
    if (res.setHeader) res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return res.end(texte);
  };

  const attendu = process.env.HEALTH_TOKEN;
  // Fermé par défaut : ces lignes disent ce que Nour a à faire aujourd'hui et
  // ce qu'il récite le matin. Ce n'est pas public.
  if (!attendu) return envoyer(503, "Pas de jeton configuré sur le serveur (HEALTH_TOKEN).");
  if (req.headers["x-growth-token"] !== attendu)
    return envoyer(401, "Jeton refusé : vérifie l'en-tête x-growth-token du raccourci.");

  const url = new URL(req.url, "http://x");
  const quand = (url.searchParams.get("quand") || "matin").toLowerCase();

  try {
    const { corps } = await texteRappel(quand === "soir" ? "soir" : "matin");
    return envoyer(200, corps);
  } catch (e) {
    return envoyer(502, "Base injoignable : " + String(e?.message || e));
  }
}
