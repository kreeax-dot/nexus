// Le texte d'un rappel, prêt à être affiché en notification.
//
// À quoi ça sert : iOS ne laisse pas une application web poser une
// notification à une heure donnée. Ce qui en est capable sur l'iPhone, c'est
// l'app Raccourcis — une automatisation à heure fixe qui appelle une adresse
// et affiche ce qu'elle renvoie. Cette adresse est donc écrite pour être lue
// par un humain, pas par un programme : elle renvoie une PHRASE, en texte
// brut, et le raccourci n'a rien à en extraire.
//
// C'est le même choix que /api/health, et pour la même raison : chaque action
// ajoutée dans Raccourcis est une occasion de se tromper.
//
//   GET /api/rappel?quand=matin        en-tête x-growth-token
//   GET /api/rappel?quand=soir
//
// Lecture seule. Cette adresse n'écrit RIEN, jamais : au pire elle se tait.

const PROJECT = "nexus-3ffb3";
const API_KEY = "AIzaSyAbWHgp0DZVSorRYoqC_mudYaSN32uZBoU";
const UID = "ndz_nexus";
const doc = (cle) =>
  `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/users/${UID}/data/${cle}?key=${API_KEY}`;

function fromFs(v) {
  if (v == null || "nullValue" in v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromFs);
  if ("mapValue" in v) {
    const out = {};
    for (const [k, x] of Object.entries(v.mapValue.fields || {})) out[k] = fromFs(x);
    return out;
  }
  return null;
}

async function lire(cle) {
  const r = await fetch(doc(cle));
  if (!r.ok) return null;
  const j = await r.json();
  return fromFs(j.fields?.v);
}

// Le jour à Paris. Une date calculée en UTC tombe la veille dès 1 h du matin
// en hiver, et un rappel « demain » afficherait alors les tâches d'après-demain.
const jourParis = (decalage = 0) => {
  const d = new Date(Date.now() + decalage * 86400000);
  return new Intl.DateTimeFormat("fr-CA", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
};

// Une tâche « tombe » un jour donné si elle y est planifiée (`scheduledFor`)
// ou si elle a été poussée dans la journée à la main (`todayFor`). Les deux
// existent côté application et ne veulent pas dire la même chose : la
// seconde ne touche jamais l'échéance.
const tombeLe = (t, jour) => t.scheduledFor === jour || t.todayFor === jour;

const liste = (taches, max = 6) => {
  const noms = taches.slice(0, max).map(t => "• " + String(t.title || "").trim()).filter(x => x.length > 2);
  const reste = taches.length - noms.length;
  return noms.join("\n") + (reste > 0 ? `\n• … et ${reste} autre${reste > 1 ? "s" : ""}` : "");
};

export default async function handler(req, res) {
  const envoyer = (code, texte) => {
    res.statusCode = code;
    if (res.setHeader) res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return res.end(texte);
  };

  const attendu = process.env.HEALTH_TOKEN;
  // Fermé par défaut, comme /api/health : ces lignes disent ce que Nour a à
  // faire aujourd'hui et ce qu'il récite le matin. Ce n'est pas public.
  if (!attendu) return envoyer(503, "Pas de jeton configuré sur le serveur (HEALTH_TOKEN).");
  if (req.headers["x-growth-token"] !== attendu)
    return envoyer(401, "Jeton refusé : vérifie l'en-tête x-growth-token du raccourci.");

  const url = new URL(req.url, "http://x");
  const quand = (url.searchParams.get("quand") || "matin").toLowerCase();
  const soir = quand === "soir";

  let routines = null, taches = null;
  try {
    [routines, taches] = await Promise.all([lire("personalRoutines"), lire("tasks")]);
  } catch (e) {
    return envoyer(502, "Base injoignable : " + String(e?.message || e));
  }

  const aujourdhui = jourParis(0);
  const demain = jourParis(1);
  const ouvertes = (Array.isArray(taches) ? taches : []).filter(t => t && !t.done);

  const morceaux = [];

  // 1. La routine. C'est elle qui est demandée en premier : le rappel du
  //    matin EST la douaa, le reste n'est qu'un bonus.
  const r = (routines || {})[soir ? "evening" : "morning"] || {};
  if (r.active && String(r.content || "").trim()) morceaux.push(String(r.content).trim());

  // 2. Les tâches. Le matin : ce qui tombe aujourd'hui, plus ce qui est déjà
  //    en retard. Le soir : ce qui tombe demain — un rappel la veille laisse
  //    le temps de s'organiser, ce qu'un rappel le jour même ne fait pas.
  if (soir) {
    const dem = ouvertes.filter(t => tombeLe(t, demain));
    if (dem.length) morceaux.push(`Demain (${dem.length}) :\n${liste(dem)}`);
  } else {
    const auj = ouvertes.filter(t => tombeLe(t, aujourdhui));
    if (auj.length) morceaux.push(`Aujourd'hui (${auj.length}) :\n${liste(auj)}`);
    const retard = ouvertes.filter(t => t.scheduledFor && t.scheduledFor < aujourdhui);
    if (retard.length) morceaux.push(`En retard (${retard.length}) :\n${liste(retard, 3)}`);
  }

  if (!morceaux.length)
    return envoyer(200, soir ? "Rien de prévu demain." : "Rien de prévu aujourd'hui.");

  return envoyer(200, morceaux.join("\n\n"));
}
