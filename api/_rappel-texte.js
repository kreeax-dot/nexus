// Le texte d'un rappel. Partagé par /api/rappel (lu par un raccourci iOS) et
// /api/push (envoyé en notification). Un seul endroit où se trouve la
// formulation : deux copies divergent au premier correctif.

const PROJECT = "nexus-3ffb3";
const API_KEY = "AIzaSyAbWHgp0DZVSorRYoqC_mudYaSN32uZBoU";
const UID = "ndz_nexus";

export const docUrl = (cle) =>
  `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/users/${UID}/data/${cle}?key=${API_KEY}`;

export function fromFs(v) {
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

export function toFs(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFs) } };
  const fields = {};
  for (const [k, x] of Object.entries(v)) fields[k] = toFs(x);
  return { mapValue: { fields } };
}

export async function lire(cle) {
  const r = await fetch(docUrl(cle));
  if (!r.ok) return null;
  const j = await r.json();
  return fromFs(j.fields?.v);
}

// Le jour à Paris. Une date calculée en UTC tombe la veille dès 1 h du matin
// en hiver, et un rappel « demain » afficherait les tâches d'après-demain.
export const jourParis = (decalage = 0) =>
  new Intl.DateTimeFormat("fr-CA", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(Date.now() + decalage * 86400000));

// L'heure murale à Paris, en minutes depuis minuit.
export const minutesParis = () => {
  const [h, m] = new Intl.DateTimeFormat("fr-FR", {
    timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(new Date()).split(":");
  return Number(h) * 60 + Number(m);
};

// Une tâche « tombe » un jour donné si elle y est planifiée (`scheduledFor`,
// le jour où l'on s'y met) ou si elle a été poussée dans la journée à la main
// (`todayFor`). `due` est autre chose : la limite. C'est la distinction que
// Nour a demandée — rentré le 8, avion le 10, des choses à faire le 8 ou le 9
// avec une limite au 10. Le rappel part le jour où il a prévu de s'y mettre,
// et dit jusqu'à quand il peut encore glisser.
const tombeLe = (t, jour) => t.scheduledFor === jour || t.todayFor === jour;

const JOURS_FR = ["dim.", "lun.", "mar.", "mer.", "jeu.", "ven.", "sam."];
const MOIS_FR = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];
const court = (iso) => {
  const d = new Date(iso + "T12:00:00Z");
  return isNaN(d) ? iso : `${JOURS_FR[d.getUTCDay()]} ${d.getUTCDate()} ${MOIS_FR[d.getUTCMonth()]}`;
};

const ligne = (t, aujourdhui) => {
  const titre = String(t.title || "").trim();
  if (titre.length < 2) return null;
  if (!t.due) return "• " + titre;
  if (t.due < aujourdhui) return `• ${titre} — dépassé depuis le ${court(t.due)}`;
  if (t.due === aujourdhui) return `• ${titre} — dernier jour`;
  return `• ${titre} — jusqu'au ${court(t.due)}`;
};

const liste = (taches, aujourdhui, max = 6) => {
  const noms = taches.slice(0, max).map(t => ligne(t, aujourdhui)).filter(Boolean);
  const reste = taches.length - noms.length;
  return noms.join("\n") + (reste > 0 ? `\n• … et ${reste} autre${reste > 1 ? "s" : ""}` : "");
};

// Rend { titre, corps } — le titre sert de ligne de tête à la notification,
// le corps est le même texte que renvoie /api/rappel.
export async function texteRappel(quand) {
  const soir = quand === "soir";
  const [routines, taches] = await Promise.all([lire("personalRoutines"), lire("tasks")]);

  const aujourdhui = jourParis(0);
  const demain = jourParis(1);
  const ouvertes = (Array.isArray(taches) ? taches : []).filter(t => t && !t.done);

  const morceaux = [];
  // La routine d'abord : le rappel EST la douaa, le reste n'est qu'un bonus.
  const r = (routines || {})[soir ? "evening" : "morning"] || {};
  if (r.active && String(r.content || "").trim()) morceaux.push(String(r.content).trim());

  // Le matin : ce qui tombe aujourd'hui, puis ce qui traîne. Le soir : ce qui
  // tombe demain — un rappel la veille laisse le temps de s'organiser, ce
  // qu'un rappel le jour même ne fait pas.
  if (soir) {
    const dem = ouvertes.filter(t => tombeLe(t, demain));
    if (dem.length) morceaux.push(`Demain (${dem.length}) :\n${liste(dem, aujourdhui)}`);
    // Ce qui n'est prévu nulle part mais dont la limite tombe demain : sans
    // cette ligne, une tâche sans jour choisi passerait l'échéance en silence.
    const limiteDemain = ouvertes.filter(t => t.due === demain && !tombeLe(t, demain));
    if (limiteDemain.length)
      morceaux.push(`Dernier jour demain (${limiteDemain.length}) :\n${liste(limiteDemain, aujourdhui)}`);
  } else {
    const auj = ouvertes.filter(t => tombeLe(t, aujourdhui));
    if (auj.length) morceaux.push(`Aujourd'hui (${auj.length}) :\n${liste(auj, aujourdhui)}`);
    const limiteAuj = ouvertes.filter(t => t.due === aujourdhui && !tombeLe(t, aujourdhui));
    if (limiteAuj.length)
      morceaux.push(`Dernier jour (${limiteAuj.length}) :\n${liste(limiteAuj, aujourdhui)}`);
    // Le retard se juge sur la LIMITE quand elle existe : une tâche prévue
    // lundi et faisable jusqu'à vendredi n'est pas en retard mardi.
    const retard = ouvertes.filter(t => {
      if (tombeLe(t, aujourdhui)) return false;
      return t.due ? t.due < aujourdhui : !!t.scheduledFor && t.scheduledFor < aujourdhui;
    });
    if (retard.length) morceaux.push(`En retard (${retard.length}) :\n${liste(retard, aujourdhui, 3)}`);
  }

  const vide = soir ? "Rien de prévu demain." : "Rien de prévu aujourd'hui.";
  return {
    titre: soir ? "Ce soir" : "Ce matin",
    corps: morceaux.length ? morceaux.join("\n\n") : vide,
  };
}

// ─── LES RAPPELS POSÉS SUR UNE TÂCHE ─────────────────────────────────────────
// Nour, le 21 décembre 2026 : « je choisis quand je suis sur une tâche si je
// fais envoyer une notification, et je peux set up la date et l'heure. »
//
//   rappel : { heure: "HH:MM", date: "YYYY-MM-DD" }
//
// Le JOUR : `rappel.date` s'il est posé, sinon le jour où la tâche est prévue.
// Une tâche qui revient ignore `date` et se rappelle à CHAQUE fois qu'elle
// revient — c'est tout l'intérêt d'une routine à durée déterminée, et poser
// trente dates à la main serait exactement ce qu'on cherche à éviter.
//
// LA FENÊTRE D'UNE HEURE, et c'est le point important. Le planificateur passe
// tous les quarts d'heure : un rappel posé à 9 h 00 part donc entre 9 h 00 et
// 9 h 15, jamais à la seconde. L'heure se choisit par quarts d'heure dans
// l'application, pour ne pas promettre une précision qui n'existe pas. On
// accepte quand même tout retard jusqu'à une heure : GitHub Actions peut
// sauter un passage, et un rappel en retard vaut mieux qu'un rappel perdu.
// Le dédoublonnage (une clé par tâche et par jour) interdit le doublon.
const FENETRE_RAPPEL = 60;

export function rappelsTaches(taches, minutes, jour) {
  const out = [];
  for (const t of Array.isArray(taches) ? taches : []) {
    if (!t || t.done || !t.id) continue;
    const h = String(t.rappel?.heure || "");
    if (!/^\d{1,2}:\d{2}$/.test(h)) continue;

    const quand = t.repete ? t.scheduledFor : (t.rappel.date || t.scheduledFor);
    if (quand !== jour) continue;

    const [hh, mm] = h.split(":").map(Number);
    const pose = hh * 60 + mm;
    if (minutes < pose || minutes >= pose + FENETRE_RAPPEL) continue;

    const titre = String(t.title || "").trim();
    if (titre.length < 2) continue;

    // Le corps dit ce qui aide à décider maintenant : le projet, et la
    // limite. Pas « tâche à faire » — la notification le dit déjà.
    const bouts = [];
    if (t.project) bouts.push(String(t.project));
    if (t.due === jour) bouts.push("dernier jour");
    else if (t.due && t.due > jour) bouts.push("jusqu'au " + court(t.due));
    else if (t.due && t.due < jour) bouts.push("dépassé depuis le " + court(t.due));

    out.push({
      cle: `t:${t.id}`,
      titre,
      corps: bouts.join(" · ") || "C'est l'heure.",
    });
  }
  return out;
}
