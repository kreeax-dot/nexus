// Relais IA — fonction serverless Vercel.
//
// Pourquoi ce fichier existe : depuis décembre 2026, Pollinations renvoie
// « Missing Turnstile token » (403) à toute requête venant d'un navigateur.
// Le même appel passe sans problème depuis un serveur. On relaie donc côté
// serveur : le navigateur parle à /api/ai, sur son propre domaine, et ne voit
// jamais le fournisseur.
//
// Effet de bord utile : si un jour on passe à un fournisseur payant, la clé
// se pose ici, en variable d'environnement, et ne descend jamais dans le
// navigateur. Un `VITE_…` serait lisible par n'importe qui dans le bundle.
//
// Variables (toutes facultatives, à poser sur Vercel) :
//   AI_API_URL   — par défaut https://text.pollinations.ai/openai
//   AI_MODEL     — par défaut openai-fast
//   AI_API_KEY   — si le fournisseur en exige une (envoyée en Bearer)

const DEFAULT_URL = "https://text.pollinations.ai/openai";

// Le 18 décembre 2026, l'analyse du soir s'est mise à échouer sans rien dire :
// l'alias "openai" pointait chez Pollinations vers un modèle retiré
// ("openai/gpt-6-luna:classic"), et le fournisseur répondait 400. On demande
// donc le modèle par son VRAI nom, pas par un alias — un alias est une
// indirection qu'on ne contrôle pas et qui peut casser du jour au lendemain.
const DEFAULT_MODEL = "openai-fast";
const MODELS_URL = "https://text.pollinations.ai/models";

// Et si celui-là disparaît à son tour, on va lire la liste des modèles
// disponibles et on reprend le premier. C'est la seule façon de ne pas
// dépendre d'un nom écrit en dur : Nour ne peut pas diagnostiquer ça
// lui-même, et un silence tue le rituel du soir.
let secoursCache = null;
async function modeleDeSecours() {
  if (secoursCache) return secoursCache;
  try {
    const r = await fetch(MODELS_URL);
    if (!r.ok) return null;
    const liste = await r.json();
    const nom = Array.isArray(liste) && liste.find(m => m && m.name)?.name;
    if (nom) secoursCache = nom;
    return nom || null;
  } catch { return null; }
}

const modeleInconnu = (status, message) =>
  status === 400 && /invalid model|model or alias|unknown model/i.test(message || "");

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST uniquement" });
  }

  const url = process.env.AI_API_URL || DEFAULT_URL;
  const key = process.env.AI_API_KEY;

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || !Array.isArray(body.messages)) {
    return res.status(400).json({ error: "messages manquant" });
  }

  // L'ordre compte : une variable posée sur Vercel passe avant tout, puis un
  // modèle demandé explicitement par la page (essai), puis le défaut. Un alias
  // périmé venant d'un vieux bundle est rattrapé plus bas, au premier 400.
  const model = process.env.AI_MODEL || body?.model || DEFAULT_MODEL;

  const demander = async (nomModele) => {
    const r = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model: nomModele,
        messages: body.messages,
        max_tokens: body.max_tokens || 500,
      }),
    });
    return { r, text: await r.text() };
  };

  try {
    // Le navigateur peut envoyer un alias périmé (une page ouverte depuis des
    // jours garde son ancien bundle) : c'est le serveur qui tranche.
    let { r: upstream, text } = await demander(model);

    if (!upstream.ok && upstream.status === 400) {
      let msg = null;
      try { msg = JSON.parse(text)?.error?.message || null; } catch { /* pas du JSON */ }
      if (modeleInconnu(400, msg)) {
        const autre = await modeleDeSecours();
        if (autre && autre !== model) ({ r: upstream, text } = await demander(autre));
      }
    }

    if (!upstream.ok) {
      // On remonte un code exploitable par l'interface plutôt qu'un simple
      // numéro HTTP : « réessaie dans 20 s » et « le service est tombé » ne se
      // disent pas à l'utilisateur de la même façon.
      let code = null, retryAfter = null, message = null;
      try {
        const j = JSON.parse(text);
        code = j?.error?.code || j?.code || null;
        message = j?.error?.message || null;
        const m = message && message.match(/retry after (\d+)/i);
        if (m) retryAfter = Number(m[1]);
      } catch { /* la réponse n'est pas du JSON */ }
      return res.status(upstream.status).json({
        error: message || `Fournisseur IA : HTTP ${upstream.status}`,
        code, retryAfter,
        detail: text.slice(0, 300),
      });
    }

    res.setHeader("Content-Type", "application/json");
    return res.status(200).send(text);
  } catch (e) {
    return res.status(502).json({ error: "Fournisseur IA injoignable", detail: String(e?.message || e) });
  }
}
