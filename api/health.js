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

const AWAKE = /\b(awake|éveill|eveill|in\s?bed|au\s?lit)\b/i;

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
  // Chaque réponse porte un champ `message` : une phrase en français, prête à
  // être affichée en notification par le raccourci. C'est le seul champ qu'il
  // ait à lire, succès comme erreur — sans ça, un échec s'affiche comme une
  // notification vide et on ne sait pas pourquoi.
  const dire = (code, message, extra = {}) =>
    res.status(code).json({ ok: code === 200, message, ...extra });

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
  if (!body || typeof body !== "object") {
    return dire(400, "Corps de requête illisible.");
  }

  const day = /^\d{4}-\d{2}-\d{2}$/.test(body.date || "") ? body.date : parisToday();

  const sleep = parseSleep(body.sleepRaw);
  const sleepMin = parseDuration(body.sleepMin) ?? (sleep ? sleep.minutes : null);

  const entry = {
    at: new Date().toISOString(),
    src: "apple-sante",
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
  };

  // Rien de chiffré compris. Deux cas très différents :
  const rien = entry.sleepMin == null && entry.steps == null && entry.restingHr == null;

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

    current[day] = { ...(current[day] || {}), ...entry };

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
      entry.restingHr != null ? `${Math.round(entry.restingHr)} bpm au repos` : null,
    ].filter(Boolean).join(" · ");

    return dire(200, rien
      ? `Reçu mais pas compris : ${entry.raw.length} caractères conservés tels quels pour le ${day}. L'analyse sera corrigée sans que tu aies à refaire la nuit.`
      : `${day} — ${resume}`,
      {
        jour: day,
        resume: resume || "Rien à signaler",
        details: { sleepMin: entry.sleepMin, steps: entry.steps, restingHr: entry.restingHr, echantillons: sleep?.samples ?? 0 },
      });
  } catch (e) {
    return dire(502, "Base injoignable : " + String(e?.message || e));
  }
}
