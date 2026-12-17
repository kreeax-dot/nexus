// Réception des données de la montre — fonction serverless Vercel.
//
// Le chemin : la Fitbit Air parle à l'app Google Health, Google Health
// recopie dans Apple Santé (synchronisation deux sens, depuis la version
// 5.05), et un raccourci iOS lit Apple Santé puis appelle cette adresse une
// fois par jour.
//
// Pourquoi passer par ici plutôt que d'écrire dans Firestore depuis le
// raccourci : l'app Raccourcis sait lire Santé et faire une requête, mais
// elle est très maladroite dès qu'il faut calculer. Le sommeil en est
// l'exemple : Apple renvoie une dizaine d'échantillons par nuit (Profond,
// Paradoxal, Éveillé…) et les additionner dans l'interface de Raccourcis
// demande une boucle et de l'arithmétique à la main. Donc le raccourci reste
// bête — il envoie ce qu'il a trouvé, tel quel — et tout le calcul est ici,
// dans du code qu'on peut lire, tester et corriger sans que Nour ait à
// refaire quoi que ce soit sur son téléphone.
//
// Le brut est toujours conservé à côté du résultat : si l'analyse se trompe,
// la donnée de la nuit n'est pas perdue pour autant, et on peut rejouer
// l'analyse plus tard.
//
// Variable d'environnement, à poser sur Vercel :
//   HEALTH_TOKEN — le mot de passe de cette adresse. SANS LUI, L'ADRESSE
//   REFUSE TOUT. C'est volontaire : une adresse qui écrit dans la base ne
//   doit pas s'ouvrir toute seule parce qu'on a oublié de la configurer.

const PROJECT = "nexus-3ffb3";
const API_KEY = "AIzaSyAbWHgp0DZVSorRYoqC_mudYaSN32uZBoU";
const UID = "ndz_nexus";
// Les mêmes valeurs que dans src/App.jsx. Elles sont publiques par
// conception (c'est ainsi que fonctionne Firebase côté web) ; la protection
// vient des règles Firestore. On les recopie plutôt que d'importer App.jsx,
// qui entraînerait tout React dans une fonction serverless.

// Le nom du document est paramétrable pour qu'on puisse éprouver cette
// fonction de bout en bout — écriture Firestore comprise — sans jamais
// toucher aux vraies données. En production la variable n'est pas posée et
// c'est donc bien `health` qui est écrit.
const DOC_NAME = process.env.HEALTH_DOC || "health";
const DOC = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/users/${UID}/data/${DOC_NAME}?key=${API_KEY}`;

// ─── Conversion entre le JSON typé de Firestore et du JavaScript ordinaire ──
// Firestore ne stocke pas { a: 1 } mais { fields: { a: { integerValue: 1 } } }.
// Deux petites fonctions suffisent pour les types qu'on manipule ici.

function fromFs(v) {
  if (v == null) return null;
  if ("nullValue" in v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(fromFs);
  if ("mapValue" in v) {
    const out = {};
    for (const [k, val] of Object.entries(v.mapValue.fields || {})) out[k] = fromFs(val);
    return out;
  }
  return null;
}

function toFs(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { booleanValue: v };
  if (typeof v === "number") {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFs) } };
  const fields = {};
  for (const [k, val] of Object.entries(v)) fields[k] = toFs(val);
  return { mapValue: { fields } };
}

// ─── Analyse du sommeil ─────────────────────────────────────────────────────
// Ce que Raccourcis envoie pour une nuit ressemble à une liste de lignes,
// chacune portant un début, une fin et un stade. On additionne la durée des
// stades où l'on dort VRAIMENT, et on écarte « Éveillé » et « Au lit » —
// sinon une nuit agitée passée huit heures au lit en compterait huit.

// Trois familles de lignes, et il ne faut surtout pas les confondre :
//
// • AU_LIT (« In Bed ») n'est pas un stade. C'est l'ENVELOPPE de la nuit, un
//   seul échantillon qui recouvre tous les autres. L'additionner — même du
//   côté « éveillé » — double la nuit. On l'écarte entièrement.
// • EVEILLE (« Awake ») est un vrai stade : du temps passé réveillé au
//   milieu de la nuit. On le mesure à part, parce que c'est précisément la
//   différence entre « j'ai dormi sept heures » et « je suis resté sept
//   heures au lit ».
// • Tout le reste (Core, Deep, REM) est du sommeil.
const AU_LIT = /\b(in\s?bed|au\s?lit)\b/i;
const EVEILLE = /\b(awake|éveill|eveill)\b/i;
const AWAKE = /\b(awake|éveill|eveill|in\s?bed|au\s?lit)\b/i;  // analyse par horodatages

function parseSleep(raw) {
  if (!raw || typeof raw !== "string") return null;

  // Tous les horodatages de la chaîne, dans l'ordre d'apparition. On accepte
  // l'ISO 8601 comme le format court que Raccourcis produit selon la langue
  // du téléphone.
  const lines = raw.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  let minutes = 0, matched = 0, first = null, last = null;

  for (const line of lines) {
    const stamps = line.match(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?/g);
    if (!stamps || stamps.length < 2) continue;

    const a = new Date(stamps[0].replace(" ", "T"));
    const b = new Date(stamps[1].replace(" ", "T"));
    if (isNaN(a) || isNaN(b) || b <= a) continue;

    matched++;
    if (!first || a < first) first = a;
    if (!last || b > last) last = b;
    if (AWAKE.test(line)) continue;           // au lit mais pas endormi
    minutes += Math.round((b - a) / 60000);
  }

  if (!matched) return null;
  return {
    minutes,
    start: first ? first.toISOString() : null,
    end: last ? last.toISOString() : null,
    samples: matched,
  };
}

// ─── Sommeil envoyé en DEUX listes parallèles ───────────────────────────────
// Ce que Raccourcis produit vraiment quand on lui demande le texte d'un
// échantillon de Santé, c'est le nom du stade et rien d'autre :
//
//     Awake / In Bed / Core / Deep / Core / REM / …
//
// Ni heure, ni durée. Mesuré sur l'iPhone de Nour le 7 décembre 2026 : 59
// lignes pour une nuit, et pas un chiffre. L'analyse par horodatages
// ci-dessus ne pouvait donc rien en tirer.
//
// La parade : le raccourci envoie une SECONDE liste, les durées, obtenue en
// choisissant la propriété « Durée » sur la même variable. Les deux listes
// ont le même nombre de lignes et le même ordre, donc la ligne i de l'une
// décrit la ligne i de l'autre. On additionne les durées dont le stade n'est
// pas « Awake » ou « In Bed » — sinon une nuit agitée passée huit heures au
// lit en compterait huit.

// Ce que Raccourcis écrit vraiment, relevé sur l'iPhone de Nour : « 7:15:00 »
// pour sept heures quinze, « 28:00 » pour vingt-huit minutes. Le format est
// donc H:MM:SS ou MM:SS, et c'est le NOMBRE DE DEUX-POINTS qui dit lequel —
// « 28:00 » n'est pas vingt-huit heures. On accepte aussi la forme en toutes
// lettres (« 1 h 5 min »), au cas où une autre langue ou une autre version
// d'iOS la produise.
function parseDureeTexte(v) {
  if (v == null) return null;
  const t = String(v).toLowerCase().trim();

  const parts = t.split(":");
  if (parts.length >= 2 && parts.every(x => /^\d+$/.test(x.trim()))) {
    const n = parts.map(x => Number(x.trim()));
    return parts.length === 3
      ? n[0] * 60 + n[1] + n[2] / 60      // H:MM:SS
      : n[0] + n[1] / 60;                 // MM:SS
  }

  let min = 0, vu = false, m;
  if ((m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:heures?|hrs?|h)\b/))) { min += parseFloat(m[1].replace(",", ".")) * 60; vu = true; }
  if ((m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:minutes?|mins?|mn)\b/)))  { min += parseFloat(m[1].replace(",", "."));      vu = true; }
  if ((m = t.match(/(\d+(?:[.,]\d+)?)\s*(?:secondes?|secs?|s)\b/)))  { min += parseFloat(m[1].replace(",", ".")) / 60; vu = true; }
  if (!vu) {
    const n = parseFloat(t.replace(",", "."));
    if (isFinite(n)) { min = n; vu = true; }
  }
  return vu ? min : null;
}

// Une fenêtre « les dernières 24 heures » ramasse souvent DEUX nuits : celle
// de cette nuit et la fin de la précédente. Mesuré chez Nour : 7 h 15 au lit
// puis 6 h 22, additionnées en 12 h 54 de « sommeil ». On découpe donc en
// sessions, et on ne garde que la dernière.
//
// Le repère, c'est « In Bed » : Apple en écrit exactement un par session,
// avant les stades qu'il recouvre. Ce qui suit un « In Bed » lui appartient,
// jusqu'au suivant.
function decouperSessions(stades, durees) {
  const sessions = [];
  let courante = null;
  for (let i = 0; i < stades.length; i++) {
    if (AU_LIT.test(stades[i])) {
      courante = { auLit: parseDureeTexte(durees[i]), lignes: [], index: [i] };
      sessions.push(courante);
      continue;
    }
    if (!courante) { courante = { auLit: null, lignes: [], index: [] }; sessions.push(courante); }
    courante.lignes.push([stades[i], durees[i]]);
    courante.index.push(i);
  }
  return sessions;
}

// ─── L'heure du coucher et celle du réveil ─────────────────────────────────
// Ce que le raccourci envoie des stades ne porte aucune heure : « Core »,
// « Deep », et une durée. On ne peut donc pas savoir À QUELLE HEURE la nuit
// a commencé — or c'est précisément la mesure qui donne les liens les plus
// nets chez Nour (« se coucher tard = prières manquées »).
//
// La parade est la même que pour les durées : deux listes parallèles de
// plus, les dates de début et de fin de chaque échantillon. Elles sont
// FACULTATIVES — le raccourci d'aujourd'hui ne les envoie pas et tout
// continue de marcher sans. Le jour où elles arrivent, on prend le début le
// plus tôt et la fin la plus tardive de la DERNIÈRE session, c'est-à-dire
// de la nuit qui vient de s'achever.
// ─── Lire une date écrite par Raccourcis ───────────────────────────────────
// Raccourcis écrit les dates dans la langue et le format du téléphone. Sur
// celui de Nour, en français, une date de début de sommeil ressemble à
// « 07/12/2026 09:39 » ou à « 7 déc. 2026 à 09:39 » — et `new Date()` ne sait
// lire ni l'une ni l'autre : la première est comprise à l'américaine (le 12
// juillet) et la seconde pas du tout.
//
// On lit donc nous-mêmes, et on refuse plutôt que de deviner : une heure de
// coucher fausse est bien pire qu'une heure de coucher absente, parce qu'elle
// se mélange aux vraies dans les analyses sans qu'on puisse la retrouver.
const MOIS_FR = {
  jan:0, fev:1, fév:1, mar:2, avr:3, mai:4, juin:5, jui:6, juil:6,
  aou:7, aoû:7, sep:8, oct:9, nov:10, dec:11, déc:11,
};

// L'écart de Paris à UTC, en minutes, à un instant donné. Calculé, jamais
// écrit en dur : il vaut 60 en hiver et 120 en été, et un décalage figé
// rendrait une nuit sur deux fausse d'une heure la moitié de l'année.
function decalageParis(ms) {
  const vu = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  }).format(new Date(ms));
  return (Date.parse(vu.replace(" ", "T") + "Z") - ms) / 60000;
}

// Une heure « murale » parisienne (07/12/2026 09:39) vers un instant réel.
function deParis(y, mo, d, h, mi) {
  const brut = Date.UTC(y, mo, d, h, mi);
  // Deux passes : la première donne l'écart approximatif, la seconde le
  // corrige pour les deux nuits de l'année où l'heure change.
  let t = brut - decalageParis(brut) * 60000;
  t = brut - decalageParis(t) * 60000;
  return new Date(t);
}

function lireDate(t) {
  const txt = String(t == null ? "" : t).trim();
  if (!txt) return null;

  // 1. ISO, avec ou sans fuseau — ce que produit un iPhone en anglais.
  let m = txt.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (m) {
    // Avec un fuseau explicite, l'horodatage se suffit à lui-même. Sans
    // fuseau, c'est une heure murale : elle est parisienne, pas UTC.
    if (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(txt)) {
      const d = new Date(txt.replace(" ", "T"));
      if (!isNaN(d)) return d;
    }
    return deParis(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  }

  // 2. 07/12/2026 09:39 — jour d'abord, comme partout en Europe.
  m = txt.match(/^(\d{1,2})[/.](\d{1,2})[/.](\d{4})(?:\D+(\d{1,2})[:h](\d{2}))?/);
  if (m) return deParis(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0));

  // 3. 7 déc. 2026 à 09:39
  m = txt.match(/^(\d{1,2})\s+([a-zéèûôà]+)\.?\s+(\d{4})\D+(\d{1,2})[:h](\d{2})/i);
  if (m) {
    const cle = m[2].toLowerCase().slice(0, 4).replace(/\.$/, "");
    const mo = MOIS_FR[cle] ?? MOIS_FR[cle.slice(0, 3)];
    if (mo != null) return deParis(+m[3], mo, +m[1], +m[4], +m[5]);
  }

  return null;
}

function datesDeLaNuit(nuit, debRaw, finRaw, nLignes) {
  const lignes = t => String(t || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const debs = lignes(debRaw), fins = lignes(finRaw);
  if (debs.length !== nLignes || fins.length !== nLignes) return { start: null, end: null };

  const lire = lireDate;
  let premier = null, dernier = null;
  for (const i of nuit.index) {
    const a = lire(debs[i]), b = lire(fins[i]);
    if (a && (!premier || a < premier)) premier = a;
    if (b && (!dernier || b > dernier)) dernier = b;
  }
  return {
    start: premier ? premier.toISOString() : null,
    end: dernier ? dernier.toISOString() : null,
  };
}

function parseSleepListes(stagesRaw, dureesRaw, debRaw, finRaw) {
  const lignes = t => String(t || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  const stades = lignes(stagesRaw), durees = lignes(dureesRaw);
  if (!stades.length || !durees.length) return null;
  // Les deux listes doivent se correspondre ligne à ligne. Si elles n'ont pas
  // la même longueur, on refuse : mieux vaut « pas compris » qu'un chiffre
  // faux calculé sur un décalage.
  if (stades.length !== durees.length) return null;

  const sessions = decouperSessions(stades, durees);
  // La liste arrive dans l'ordre chronologique : la dernière session est la
  // nuit qui vient de s'achever. Les précédentes sont conservées dans le
  // brut, elles ne sont simplement pas comptées deux fois.
  const nuit = sessions[sessions.length - 1];
  if (!nuit) return null;

  let minutes = 0, lues = 0, eveil = 0;
  for (const [stade, duree] of nuit.lignes) {
    const d = parseDureeTexte(duree);
    if (d == null) continue;
    lues++;
    if (EVEILLE.test(stade)) { eveil += d; continue; }
    minutes += d;
  }
  if (!lues) return null;
  const quand = datesDeLaNuit(nuit, debRaw, finRaw, stades.length);
  return {
    minutes: Math.round(minutes),
    eveilMin: Math.round(eveil),
    auLitMin: nuit.auLit != null ? Math.round(nuit.auLit) : null,
    sessions: sessions.length,
    start: quand.start, end: quand.end, samples: lues,
  };
}

// ─── HEALTH AUTO EXPORT ─────────────────────────────────────────────────────
// Le vrai problème du raccourci n'est pas qu'il soit mal réglé : c'est qu'il
// envoie des DURÉES SANS DATES. Aucun réglage ne corrige ça, et chaque
// correction demande à Nour une demi-heure dans Raccourcis — exactement ce
// qu'il ne veut plus faire.
//
// Health Auto Export est une application iPhone faite pour ça : elle lit
// Apple Santé et poste du JSON horodaté à une adresse, toute seule, tous les
// jours. Une fois réglée, on n'y retouche jamais.
//
// Ce lecteur est VOLONTAIREMENT TOLÉRANT : le format exact de l'application
// n'est pas documenté publiquement, donc on reconnaît plusieurs écritures
// possibles de chaque champ, et tout ce qu'on n'a pas compris est conservé
// dans `raw`. Un seul envoi réel suffira alors à finir le travail, sans
// qu'aucune nuit ait été perdue entre-temps.
const HAE_CHAMPS = {
  step_count:              "steps",
  steps:                   "steps",
  resting_heart_rate:      "restingHr",
  heart_rate_variability:  "hrv",
  active_energy:           "activeKcal",
  apple_exercise_time:     "exerciseMin",
  respiratory_rate:        "respRate",
  blood_oxygen_saturation: "spo2",
  vo2_max:                 "vo2max",
  weight_body_mass:        "poids",
};

// Les heures de Health Auto Export arrivent en heures décimales (7.4) ; un
// autre export pourrait envoyer des minutes. Au-delà de 24, c'est forcément
// des minutes : personne ne dort vingt-cinq heures.
const enMinutes = (v) => {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) return null;
  return Math.round(n > 24 ? n : n * 60);
};

const premierDe = (o, cles) => {
  for (const c of cles) {
    if (o && o[c] != null && o[c] !== "") return o[c];
  }
  return null;
};

// La date d'un point Health Auto Export : « 2026-12-17 00:00:00 +0100 ».
// On ne garde que le jour, tel qu'il a été écrit par le téléphone — le
// convertir en UTC le ferait basculer la veille une nuit sur deux.
const jourHAE = (v) => {
  const m = String(v || "").match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
};

// Health Auto Export poste une enveloppe { data: { metrics: [...] } }, chaque
// mesure portant une LISTE de points datés. Avec « Summarize Data » et un
// regroupement par jour, il y a un point par jour — et l'envoi peut couvrir
// plusieurs jours d'un coup, ce qui comble tout seul une coupure.
//
// Le lecteur rend donc UN OBJET PAR JOUR, du plus ancien au plus récent. Il
// reste volontairement tolérant (plusieurs noms acceptés pour chaque champ,
// brut conservé) : le format n'est pas documenté publiquement dans le détail,
// et une donnée mal lue ne doit jamais être une donnée perdue.
function lireHealthAutoExport(body) {
  // « Batch Requests » peut envoyer un tableau d'enveloppes.
  if (Array.isArray(body)) {
    const tout = body.map(lireHealthAutoExport).filter(Boolean).flat();
    return tout.length ? tout : null;
  }
  const metrics = body?.data?.metrics || body?.metrics;
  if (!Array.isArray(metrics) || !metrics.length) return null;

  const brut = JSON.stringify(body).slice(0, 20000);
  const parJour = new Map();
  const pour = (d) => {
    if (!parJour.has(d)) parJour.set(d, { date: d, raw: brut });
    return parJour.get(d);
  };
  let vu = false;

  for (const m of metrics) {
    const nom = String(m?.name || "").toLowerCase();
    const pts = Array.isArray(m?.data) ? m.data : [];
    for (const pt of pts) {
      const d = jourHAE(premierDe(pt, ["date", "sleepStart", "startDate", "start"]));
      if (!d) continue;
      if (lirePoint(nom, pt, pour(d))) vu = true;
    }
  }
  if (!vu) return null;
  return [...parJour.keys()].sort().map(d => parJour.get(d));
}

// Un point, une mesure, un jour. Rend vrai si quelque chose a été compris.
function lirePoint(nom, dernier, out) {
  {
    if (nom === "sleep_analysis" || nom === "sleep") {
      const stades = ["core", "deep", "rem"]
        .map(k => Number(dernier?.[k]))
        .filter(x => isFinite(x) && x > 0);
      const total = premierDe(dernier, ["totalSleep", "asleep", "sleep", "value", "qty"])
                 ?? (stades.length ? stades.reduce((a, b) => a + b, 0) : null);
      const mins = total == null ? null : enMinutes(total);
      if (mins != null) out.sleepMin = mins;
      const lit = premierDe(dernier, ["inBed", "inbed"]);
      if (lit != null) out.inBedMin = enMinutes(lit);
      const eveil = premierDe(dernier, ["awake", "eveille"]);
      if (eveil != null) out.awakeMin = enMinutes(eveil);
      const deb = premierDe(dernier, ["sleepStart", "startDate", "inBedStart", "date"]);
      const fin = premierDe(dernier, ["sleepEnd", "endDate", "inBedEnd"]);
      if (deb) out.sleepStart = String(deb);
      if (fin) out.sleepEnd = String(fin);
      return out.sleepMin != null;
    }

    const champ = HAE_CHAMPS[nom];
    if (!champ) return false;
    const q = premierDe(dernier, ["qty", "value", "Avg", "avg", "sum"]);
    const n = Number(q);
    if (!isFinite(n)) return false;
    out[champ] = champ === "steps" || champ === "exerciseMin"
      ? Math.round(n) : Math.round(n * 10) / 10;
    return true;
  }
}

// Une durée envoyée telle quelle : un nombre de minutes, « 7h12 », « 7:12 »…
function parseDuration(v) {
  if (v == null) return null;
  if (typeof v === "number" && isFinite(v)) return Math.round(v);
  const s = String(v).trim();
  if (!s) return null;
  let m = s.match(/^(\d+)\s*[h:]\s*(\d{1,2})/i);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  m = s.match(/(\d+(?:[.,]\d+)?)\s*h/i);
  if (m) return Math.round(parseFloat(m[1].replace(",", ".")) * 60);
  m = s.match(/(\d+(?:[.,]\d+)?)/);
  return m ? Math.round(parseFloat(m[1].replace(",", "."))) : null;
}

const num = v => {
  if (v == null || v === "") return null;
  const n = parseFloat(String(v).replace(/[^\d.,-]/g, "").replace(",", "."));
  return isFinite(n) ? n : null;
};

// La date du jour à Paris, sans dépendance : le raccourci tourne la nuit ou
// au réveil, et une date calculée en UTC tomberait régulièrement la veille.
function parisToday() {
  return new Intl.DateTimeFormat("fr-CA", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

export default async function handler(req, res) {
  // La réponse est une PHRASE EN FRANÇAIS, en texte brut, pas du JSON.
  //
  // Pourquoi : à l'autre bout il y a une notification sur un téléphone, lue
  // par un humain. En renvoyant du JSON, le raccourci affichait
  // `{"jour":"2026-12-06","message":"…","details":{…}}` — illisible — et il
  // fallait lui ajouter une action « Obtenir la valeur du dictionnaire »
  // juste pour en extraire la phrase. Une action de plus dans une interface
  // où chaque action est une occasion de se tromper, pour rien : le texte
  // brut EST déjà la phrase.
  //
  // Le détail chiffré n'est pas perdu pour autant : il est écrit dans
  // Firestore à chaque envoi, et `?format=json` le renvoie tel quel quand on
  // veut éprouver l'adresse depuis un script.
  const enJson = /[?&]format=json\b/.test(String(req.url || ""));
  const dire = (code, message, extra = {}) => {
    if (enJson) return res.status(code).json({ ok: code === 200, message, ...extra });
    res.statusCode = code;
    if (res.setHeader) res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return res.end(message);
  };

  if (req.method !== "POST") {
    return dire(405, "Cette adresse n'accepte que POST.");
  }

  const expected = process.env.HEALTH_TOKEN;
  if (!expected) {
    // Fermé par défaut. Mieux vaut que rien ne marche et qu'on sache
    // pourquoi, plutôt qu'une adresse d'écriture ouverte à tout l'internet
    // parce qu'une variable manquait.
    return dire(503, "Le serveur n'a pas de jeton configuré (HEALTH_TOKEN). Rien n'a été enregistré.");
  }

  const given = req.headers["x-growth-token"];
  if (given !== expected) {
    return dire(401, "Jeton refusé : vérifie l'en-tête x-growth-token du raccourci.");
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = { sleepRaw: body }; }
  }
  // Health Auto Export envoie sa propre enveloppe. On la traduit AVANT tout
  // le reste, pour que la suite ne connaisse qu'un seul format.
  // Health Auto Export peut couvrir plusieurs jours d'un seul envoi : le
  // dernier suit le chemin normal, les précédents sont écrits en plus. C'est
  // ce qui rattrape tout seul une coupure, sans rien à relancer à la main.
  const hae = lireHealthAutoExport(body);
  let joursEnPlus = [];
  if (hae && hae.length) {
    joursEnPlus = hae.slice(0, -1);
    body = { ...hae[hae.length - 1], src: "health-auto-export" };
  }
  if (!body || typeof body !== "object") {
    return dire(400, "Corps de requête illisible.");
  }

  const day = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : parisToday();

  // Deux lectures possibles, dans l'ordre : les horodatages s'il y en a
  // (format d'un autre téléphone, ou d'un raccourci amélioré plus tard),
  // sinon les deux listes parallèles stades + durées.
  const sleep = parseSleep(body.sleepRaw)
             || parseSleepListes(body.sleepRaw, body.sleepDur, body.sleepDeb, body.sleepFin);
  let sleepMin = parseDuration(body.sleepMin) ?? (sleep ? sleep.minutes : null);

  // ── CE QUI A FAIT MENTIR LE SOMMEIL PENDANT DIX JOURS ────────────────────
  // Le raccourci envoie des DURÉES sans dates : « 4:00 », « 7:15:00 »… Rien
  // ne dit à quelle nuit chaque échantillon appartient, ni même s'il y en a
  // plusieurs dans le lot. Quand Apple Santé coupe une nuit en deux par un
  // marqueur « au lit », la dernière session n'est que la fin de la nuit —
  // d'où un 11 décembre à 1 h 48 et un 14 à 3 h 06, enregistrés sans un mot.
  //
  // On ne devine pas : une nuit qu'on ne sait pas lire est marquée DOUTEUSE
  // et l'application la laisse de côté. Un trou se voit et se comble ; un
  // chiffre faux se mélange aux vrais et fausse tout ce qui les croise, sans
  // que rien ne le signale jamais.
  const horodate = !!(sleep?.start && sleep?.end);
  let douteux = false, pourquoiDouteux = null;
  if (sleepMin != null && !horodate) {
    // Mêmes bornes que nuitFiable() côté application : 4 h – 10 h. Elles ne
    // valent QUE pour une nuit sans horodatage ; une nuit horodatée passe
    // toujours, parce qu'on sait exactement ce qu'elle couvre.
    if (sleepMin < 240)      { douteux = true; pourquoiDouteux = "moins de quatre heures, probablement un bout de nuit"; }
    else if (sleepMin > 600) { douteux = true; pourquoiDouteux = "plus de dix heures, probablement deux nuits additionnées ou du temps au lit compté comme dormi"; }
    else if (sleep && sleep.sessions > 1 && sleep.samples < 6) {
      douteux = true; pourquoiDouteux = "la nuit a été coupée et il reste trop peu d'échantillons";
    }
  }

  const entry = {
    at: new Date().toISOString(),
    src: body.src || "apple-sante",
    douteux,
    pourquoiDouteux,
    sleepMin: sleepMin ?? null,
    sleepStart: sleep?.start ?? (body.sleepStart || null),
    sleepEnd: sleep?.end ?? (body.sleepEnd || null),
    steps: num(body.steps),
    restingHr: num(body.restingHr),
    // Le brut, toujours. La limite était à 4 000 caractères ; un iPhone
    // renvoie en réalité près de 300 échantillons pour une seule nuit (la
    // montre découpe le sommeil en stades de quelques minutes), soit une
    // vingtaine de milliers de caractères. Coupée à 4 000, la nuit perdait
    // sa fin — et c'est justement la fin qui porte l'heure de réveil.
    // 60 000 laisse de la marge et reste très loin du maximum d'un document
    // Firestore (1 Mo), même avec une année de nuits dans le même document.
    raw: typeof body.sleepRaw === "string" ? body.sleepRaw.slice(0, 60000) : null,
    rawDur: typeof body.sleepDur === "string" ? body.sleepDur.slice(0, 60000) : null,
    // Le temps passé éveillé au lit : la montre le mesure, et c'est la
    // différence entre « j'ai dormi 7 h » et « je suis resté 7 h au lit ».
    awakeMin: sleep?.eveilMin ?? null,
    inBedMin: sleep?.auLitMin ?? null,
  };

  // ── Les mesures en plus ───────────────────────────────────────────────────
  // Sommeil et pas ne suffisent pas à faire des hypothèses intéressantes : la
  // variabilité cardiaque, la fréquence au repos et l'exercice sont ce qui
  // relie le corps à l'humeur et au travail. La montre les mesure déjà et
  // Santé les range ; ce qui manquait, c'est que le serveur sache les lire.
  //
  // Elles sont TOUTES facultatives et le serveur les accepte dès maintenant,
  // avant même que le raccourci ne les envoie : le jour où un bloc est ajouté
  // sur le téléphone, il n'y a rien à redéployer ici. Chaque clé est acceptée
  // sous plusieurs noms parce qu'un raccourci recopié à la main ne porte pas
  // toujours le même libellé.
  const SUPPLEMENTS = {
    hrv:         ["hrv", "hrvms", "variabilite", "variabilitecardiaque"],
    hrRepos:     ["hrrepos", "restinghr", "fcrepos"],      // doublon volontaire de restingHr
    hrMoyen:     ["hrmoyen", "hravg", "fcmoyenne"],
    hrMax:       ["hrmax", "fcmax"],
    hrMarche:    ["hrmarche", "walkinghr"],
    activeKcal:  ["activekcal", "energieactive", "activeenergy"],
    exerciseMin: ["exercisemin", "minutesexercice", "exercice"],
    standHours:  ["standhours", "heuresdebout"],
    respRate:    ["resprate", "frequencerespiratoire", "respiration"],
    spo2:        ["spo2", "oxygene", "oxygensaturation"],
    vo2max:      ["vo2max", "vo2"],
    poids:       ["poids", "weight"],
  };
  // On range les clés reçues en minuscules sans accents ni séparateurs, pour
  // qu'« Energie active », « energie_active » et « activeEnergy » tombent au
  // même endroit.
  const aplati = {};
  for (const [k, v] of Object.entries(body || {})) {
    aplati[String(k).toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "")] = v;
  }
  for (const [champ, alias] of Object.entries(SUPPLEMENTS)) {
    for (const a of alias) {
      if (aplati[a] == null || aplati[a] === "") continue;
      // Les minutes peuvent arriver en « 9 », « 9 min » ou « 0:09:00 » :
      // parseDureeTexte sait lire les trois, num ne sait lire que les deux
      // premiers. On essaie donc le lecteur de durée d'abord pour ces champs.
      const brut = aplati[a];
      const v = champ === "exerciseMin" ? (parseDureeTexte(brut) ?? num(brut)) : num(brut);
      if (v != null) { entry[champ] = v; break; }
    }
  }
  // restingHr reste le champ de référence : si seul hrRepos est arrivé, on
  // remplit l'ancien nom pour que rien de ce qui lit déjà la base ne change.
  if (entry.restingHr == null && entry.hrRepos != null) entry.restingHr = entry.hrRepos;
  delete entry.hrRepos;

  // Rien de chiffré compris. Deux cas très différents :
  const rien = entry.sleepMin == null && entry.steps == null && entry.restingHr == null
            && entry.hrv == null && entry.activeKcal == null && entry.exerciseMin == null;

  // 1. Rien du tout n'est arrivé — le raccourci n'a rien trouvé dans Santé.
  //    Là il n'y a rien à garder, et le dire est plus utile qu'écrire une
  //    ligne vide qui ferait croire que la nuit a été enregistrée.
  if (rien && !entry.raw) {
    return dire(422, "Rien reçu : le raccourci n'a trouvé aucune donnée dans Santé.", {
      recu: Object.keys(body),
    });
  }

  // 2. Du texte est bien arrivé, mais l'analyse ne l'a pas compris. On
  //    l'enregistre QUAND MÊME, marqué `unparsed`. Le format exact que
  //    produit Raccourcis dépend de la langue et de la version d'iOS : si on
  //    jetait ce texte, il faudrait attendre la nuit suivante à chaque
  //    correction de l'analyse. Conservé, l'analyse peut être rejouée.
  entry.unparsed = rien;

  try {
    // Lecture, fusion, écriture. Cette adresse est la seule à écrire le
    // document `health`, donc deux exécutions ne peuvent pas se marcher
    // dessus — et on ne touche jamais aux autres jours.
    let current = {};
    const got = await fetch(DOC);
    if (got.ok) {
      const json = await got.json();
      current = fromFs(json.fields?.v) || {};
    } else if (got.status !== 404) {
      const detail = await got.text();
      return dire(502, "La base a refusé la lecture.", { detail: detail.slice(0, 300) });
    }

    // ── Une nuit déjà mesurée ne peut que s'allonger ────────────────────
    // Si le raccourci part pendant que Nour dort — automatisation réglée
    // trop tard, ou nuit commencée plus tôt que d'habitude — la session
    // « en cours » ne fait que quelques dizaines de minutes, et elle
    // écraserait la vraie nuit déjà enregistrée le matin.
    //
    // Apple n'enlève jamais de minutes à une nuit passée : il n'en ajoute.
    // Une mesure PLUS COURTE pour un jour déjà renseigné est donc toujours
    // une mesure incomplète, jamais une correction. On garde l'ancienne,
    // avec son brut, pour que les chiffres et le texte restent cohérents.
    // Les pas, eux, sont toujours mis à jour : eux grandissent dans la
    // journée, et la dernière valeur est la bonne.
    const avant = current[day] || {};
    const nuitTronquee =
      avant.sleepMin != null && entry.sleepMin != null && entry.sleepMin < avant.sleepMin;
    if (nuitTronquee) {
      entry.sleepMin   = avant.sleepMin;
      entry.awakeMin   = avant.awakeMin ?? null;
      entry.inBedMin   = avant.inBedMin ?? null;
      entry.sleepStart = avant.sleepStart ?? null;
      entry.sleepEnd   = avant.sleepEnd ?? null;
      entry.raw        = avant.raw ?? entry.raw;
      entry.rawDur     = avant.rawDur ?? entry.rawDur;
    }

    current[day] = { ...avant, ...entry };

    // Les jours précédents du même envoi. Même règle de vraisemblance, et
    // comme pour le jour courant une nuit déjà enregistrée ne peut que
    // s'allonger : on n'écrase jamais une mesure plus longue.
    for (const j of joursEnPlus) {
      if (!j.date) continue;
      const vieux = current[j.date] || {};
      const horo = !!(j.sleepStart && j.sleepEnd);
      let dt = false, pq = null;
      if (j.sleepMin != null && !horo) {
        if (j.sleepMin < 240)      { dt = true; pq = "moins de quatre heures, probablement un bout de nuit"; }
        else if (j.sleepMin > 600) { dt = true; pq = "plus de dix heures, probablement deux nuits additionnées ou du temps au lit compté comme dormi"; }
      }
      const garde = vieux.sleepMin != null && j.sleepMin != null && j.sleepMin < vieux.sleepMin;
      current[j.date] = {
        ...vieux, ...j,
        at: new Date().toISOString(),
        src: "health-auto-export",
        douteux: garde ? (vieux.douteux ?? false) : dt,
        pourquoiDouteux: garde ? (vieux.pourquoiDouteux ?? null) : pq,
        sleepMin: garde ? vieux.sleepMin : (j.sleepMin ?? vieux.sleepMin ?? null),
      };
    }

    const put = await fetch(DOC, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { v: toFs(current) } }),
    });
    if (!put.ok) {
      const detail = await put.text();
      return dire(502, "La base a refusé l'écriture.", { detail: detail.slice(0, 300) });
    }

    // On renvoie ce qui a été compris, pas un simple « OK » : le raccourci
    // l'affiche en notification, et Nour voit d'un coup d'œil si la nuit a
    // bien été lue sans avoir à ouvrir l'application.
    const h = entry.sleepMin != null ? Math.floor(entry.sleepMin / 60) : null;
    const m = entry.sleepMin != null ? entry.sleepMin % 60 : null;
    const resume = [
      entry.sleepMin != null ? `Sommeil ${h} h ${String(m).padStart(2, "0")}` : null,
      entry.steps != null ? `${Math.round(entry.steps).toLocaleString("fr-FR")} pas` : null,
      entry.awakeMin ? `${entry.awakeMin} min éveillé` : null,
      entry.restingHr != null ? `${Math.round(entry.restingHr)} bpm au repos` : null,
      entry.hrv != null ? `VFC ${Math.round(entry.hrv)} ms` : null,
      entry.activeKcal != null ? `${Math.round(entry.activeKcal)} kcal actives` : null,
      entry.exerciseMin != null ? `${Math.round(entry.exerciseMin)} min d'exercice` : null,
    ].filter(Boolean).join(" · ");

    return dire(200, rien
      ? `Reçu mais pas compris : ${entry.raw.length} caractères conservés tels quels pour le ${day}. L'analyse sera corrigée sans que tu aies à refaire la nuit.`
      : nuitTronquee
        ? `${day} — ${resume} (nuit déjà enregistrée ce matin, conservée : la mesure reçue était plus courte)`
        : `${day} — ${resume}`,
      {
        jour: day,
        resume: resume || "Rien à signaler",
        details: {
        sleepMin: entry.sleepMin, steps: entry.steps, restingHr: entry.restingHr,
        auLitMin: entry.inBedMin, eveilMin: entry.awakeMin,
        hrv: entry.hrv ?? null, activeKcal: entry.activeKcal ?? null,
        exerciseMin: entry.exerciseMin ?? null,
        echantillons: sleep?.samples ?? 0,
        // Combien de nuits la fenêtre a ramassées. Plus de 1 est normal :
        // seule la dernière est comptée.
        sessions: sleep?.sessions ?? 1,
      },
      });
  } catch (e) {
    return dire(502, "Base injoignable : " + String(e?.message || e));
  }
}

// Exporté pour les tests hors ligne (scripts/test-health.mjs). Vercel ne
// sert que le défaut ; un export de plus ne change rien au déploiement.
export { lireHealthAutoExport };
