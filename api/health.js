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
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST uniquement" });
  }

  const expected = process.env.HEALTH_TOKEN;
  if (!expected) {
    // Fermé par défaut. Mieux vaut que rien ne marche et qu'on sache
    // pourquoi, plutôt qu'une adresse d'écriture ouverte à tout l'internet
    // parce qu'une variable manquait.
    return res.status(503).json({
      error: "HEALTH_TOKEN n'est pas configuré sur le serveur",
      aide: "Poser la variable HEALTH_TOKEN dans les réglages Vercel du projet, puis redéployer.",
    });
  }

  const given = req.headers["x-growth-token"];
  if (given !== expected) {
    return res.status(401).json({ error: "Jeton invalide" });
  }

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = { sleepRaw: body }; }
  }
  if (!body || typeof body !== "object") {
    return res.status(400).json({ error: "Corps de requête illisible" });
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
    // Le brut, toujours. Tronqué pour ne pas gonfler le document.
    raw: typeof body.sleepRaw === "string" ? body.sleepRaw.slice(0, 4000) : null,
  };

  // Rien d'exploitable : on le dit, plutôt que d'écrire une ligne vide qui
  // ferait croire que la nuit a été enregistrée.
  if (entry.sleepMin == null && entry.steps == null && entry.restingHr == null) {
    return res.status(422).json({
      error: "Aucune donnée reconnue",
      recu: Object.keys(body),
      apercu: typeof body.sleepRaw === "string" ? body.sleepRaw.slice(0, 200) : null,
    });
  }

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
      return res.status(502).json({ error: "Lecture Firestore refusée", detail: detail.slice(0, 300) });
    }

    current[day] = { ...(current[day] || {}), ...entry };

    const put = await fetch(DOC, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fields: { v: toFs(current) } }),
    });
    if (!put.ok) {
      const detail = await put.text();
      return res.status(502).json({ error: "Écriture Firestore refusée", detail: detail.slice(0, 300) });
    }

    // On renvoie ce qui a été compris, pas un simple « OK » : le raccourci
    // l'affiche en notification, et Nour voit d'un coup d'œil si la nuit a
    // bien été lue sans avoir à ouvrir l'application.
    const h = entry.sleepMin != null ? Math.floor(entry.sleepMin / 60) : null;
    const m = entry.sleepMin != null ? entry.sleepMin % 60 : null;
    return res.status(200).json({
      ok: true,
      jour: day,
      resume: [
        entry.sleepMin != null ? `Sommeil ${h} h ${String(m).padStart(2, "0")}` : null,
        entry.steps != null ? `${Math.round(entry.steps).toLocaleString("fr-FR")} pas` : null,
        entry.restingHr != null ? `${Math.round(entry.restingHr)} bpm au repos` : null,
      ].filter(Boolean).join(" · ") || "Rien à signaler",
      details: { sleepMin: entry.sleepMin, steps: entry.steps, restingHr: entry.restingHr, echantillons: sleep?.samples ?? 0 },
    });
  } catch (e) {
    return res.status(502).json({ error: "Firestore injoignable", detail: String(e?.message || e) });
  }
}
