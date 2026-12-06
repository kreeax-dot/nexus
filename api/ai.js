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
//   AI_MODEL     — par défaut openai
//   AI_API_KEY   — si le fournisseur en exige une (envoyée en Bearer)

const DEFAULT_URL = "https://text.pollinations.ai/openai";
const DEFAULT_MODEL = "openai";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST uniquement" });
  }

  const url = process.env.AI_API_URL || DEFAULT_URL;
  const model = process.env.AI_MODEL || DEFAULT_MODEL;
  const key = process.env.AI_API_KEY;

  let body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  if (!body || !Array.isArray(body.messages)) {
    return res.status(400).json({ error: "messages manquant" });
  }

  try {
    const upstream = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model: body.model || model,
        messages: body.messages,
        max_tokens: body.max_tokens || 500,
      }),
    });

    const text = await upstream.text();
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
